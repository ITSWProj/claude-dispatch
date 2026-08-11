/**
 * claude-dispatch — server MCP che espone Claude Code a Claude Desktop.
 *
 * COS'È UN SERVER MCP STDIO
 * Non è un servizio in ascolto su una porta: è un processo figlio.
 * Claude Desktop lo lancia e ci parla scrivendo su stdin e leggendo da stdout,
 * scambiando messaggi JSON-RPC (uno per riga).
 *
 * DA CUI DISCENDE LA REGOLA PIÙ IMPORTANTE DI QUESTO FILE:
 * mai console.log(). Ogni byte scritto su stdout finisce nel canale del
 * protocollo e corrompe il messaggio. Per il debug si usa console.error(),
 * che scrive su stderr ed è ignorato dal protocollo.
 *
 * CICLO DI VITA
 * Il processo nasce e muore con Claude Desktop. Ogni modifica a questo file
 * richiede un riavvio completo del client (chiusura anche dall'area di notifica).
 * Di conseguenza tutto lo stato tenuto in memoria — vedi le Map qui sotto —
 * evapora al riavvio.
 *
 * ---------------------------------------------------------------------------
 * NOVITÀ 0.3.0 — PERCHÉ ESISTE IL CONTROLLO DI CONCORRENZA
 * ---------------------------------------------------------------------------
 * Ogni istanza di Claude Code è un processo Node con un contesto in memoria:
 * costa centinaia di MB. Il modello, se una chiamata gli sembra fallita, tende
 * a RIPROVARE — e senza un freno ogni tentativo apre un'istanza nuova. Quattro
 * o cinque tentativi bastano a esaurire la RAM e a congelare la macchina.
 *
 * La difesa è a tre strati, dal più affidabile al meno:
 *
 *   1. TETTO RIGIDO (MAX_CONCORRENTI). Deterministico, non dipende da nessuna
 *      decisione del modello né dell'utente. È l'unico strato che regge anche
 *      quando tutto il resto sbaglia, incluso un loop di retry.
 *   2. GUARD PER PROGETTO. Se sul progetto c'è già un lavoro vivo, non se ne
 *      avvia un secondo: si chiede all'utente cosa fare.
 *   3. DESCRIPTION DEGLI STRUMENTI. Dicono al modello di guardare prima
 *      claude_status. È persuasione, non applicazione: non ci si fa affidamento
 *      da sola, ma senza di essa gli strati 1 e 2 scattano di continuo.
 *
 * NOTA IMPORTANTE: il conteggio deve coprire ENTRAMBE le vie che generano
 * processi, claude_start e claude_run. Fino alla 0.2.0 i processi di claude_run
 * non erano registrati da nessuna parte — erano istanze vive e invisibili al
 * server. Da qui la Map `jobsRun`.
 *
 * ---------------------------------------------------------------------------
 * NOVITÀ 0.4.0 — FALLIMENTI CHE NON VANNO RITENTATI
 * ---------------------------------------------------------------------------
 * Stesso problema del tetto di concorrenza, altra causa. Un errore di
 * autenticazione o di quota, riportato come fallimento generico, somiglia a un
 * guasto transitorio: il modello riprova, e ogni tentativo è uno spawn che
 * costa secondi e memoria per fallire in modo identico.
 *
 * La risposta è un CIRCUITO che si apre al primo fallimento riconosciuto e fa
 * fallire i successivi in un millisecondo, con un messaggio che dice cosa fare.
 * Ma la durata NON può essere unica, perché le cause non si comportano allo
 * stesso modo:
 *
 *   - PERSISTENTE (login scaduto, token revocato, nessuna credenziale
 *     risolvibile): nessuna attesa lo risolve, serve un'azione umana. Circuito
 *     appiccicoso finché non lo si riapre a mano.
 *   - TRANSITORIO (il rinnovo del token fallito una volta): si risolve da solo
 *     alla chiamata successiva. Circuito brevissimo, poi si riverifica sul campo.
 *   - QUOTA (limite di piano, crediti esauriti): si risolve da solo, ma a un
 *     orario noto che il messaggio d'errore spesso contiene.
 *
 * PERCHÉ IL CASO TRANSITORIO ESISTE DAVVERO: il token OAuth scade, e la prima
 * invocazione dopo una pausa lunga lo rinnova e riscrive il file di credenziali.
 * Osservabile: quel file resta intoccato per un'intera giornata di lavoro e
 * cambia solo al primo comando del mattino. In quella finestra l'autenticazione
 * è in movimento.
 *
 * E QUI IL DISPATCH SI FA MALE DA SOLO: lanciando in parallelo, può mandare due
 * processi a freddo sullo stesso rinnovo. Uno ruota il token, l'altro si ritrova
 * quello vecchio. Un utente al terminale apre una sessione per volta e questa
 * corsa non la vede mai. Da qui il LOCK DI RISCALDAMENTO più sotto.
 *
 * La correzione strutturale, però, è fuori da questo file: autenticarsi con un
 * token a vita lunga (`claude setup-token`) passato nel campo "env" della
 * configurazione di Claude Desktop. Chi non usa il login salvato non attraversa
 * mai il percorso di rinnovo, e tutto questo capitolo diventa inutile.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { spawn, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// L'estensione .js negli import dell'SDK non è un refuso: l'SDK è scritto in
// TypeScript ma distribuito compilato, e la risoluzione ESM richiede il
// percorso reale del file compilato. Senza .js, Node non risolve il modulo.

// ---------------------------------------------------------------------------
// DIFFERENZE DI PIATTAFORMA
// ---------------------------------------------------------------------------

/**
 * Tutto ciò che cambia tra Windows e Unix è concentrato qui, in uccidiAlbero()
 * e nelle due funzioni di ispezione dei processi. Il resto del file è identico
 * ovunque.
 *
 * Le tre differenze storiche sono legate tra loro, e conviene vederle insieme:
 *
 * 1. IL COMANDO. Su Windows l'installazione di Claude Code produce `claude.cmd`,
 *    uno script batch. Su Unix produce `claude`, uno script con shebang che il
 *    kernel sa eseguire direttamente.
 *
 * 2. COME LANCIARLO. Uno script batch non è un eseguibile: solo cmd.exe lo sa
 *    interpretare, da cui `shell: true` su Windows. Su Unix non serve — ed è un
 *    guadagno anche di sicurezza, perché senza shell la command injection non ha
 *    proprio dove attaccarsi.
 *
 * 3. COME UCCIDERLO. Su Windows, passando dalla shell, il processo che otteniamo
 *    è cmd.exe: i suoi discendenti (claude, node, l'agente) non muoiono con lui,
 *    e servono le opzioni ad albero di taskkill. Su Unix il problema è lo stesso
 *    ma la soluzione è nativa: `detached: true` rende il figlio capostipite di un
 *    process group, e da lì un solo segnale raggiunge tutto il gruppo.
 *
 * CONSEGUENZA DA TENERE A MENTE NELLA 0.3.0: su Windows il pid che salviamo è
 * quello di cmd.exe, non dell'agente. Va benissimo per sapere SE il lavoro è
 * vivo e per ucciderlo, ma le misure di RAM e CPU lette su quel pid sono quelle
 * del guscio, non del lavoro vero. Su Unix il pid è direttamente `claude` e le
 * misure sono significative. Le funzioni di ispezione lo dichiarano dove serve.
 */
const isWindows = process.platform === "win32";

const COMANDO_CLAUDE = isWindows ? "claude.cmd" : "claude";

const OPZIONI_SPAWN = isWindows ? { shell: true } : { detached: true };

// ---------------------------------------------------------------------------
// STATO CONDIVISO
// ---------------------------------------------------------------------------

/**
 * Registro dei lavori in background, indicizzato per job_id.
 *
 * Esiste perché nel modello asincrono il processo figlio deve SOPRAVVIVERE
 * alla chiamata che lo ha creato: claude_start ritorna subito, ma il lavoro
 * continua. Senza un riferimento esterno perderemmo sia il modo di leggerne
 * il risultato sia il modo di ucciderlo.
 */
const jobs = new Map();

/**
 * Registro dei processi di claude_run, indicizzato per pid.
 *
 * claude_run attende il risultato dentro la propria chiamata, quindi non serve
 * una maniglia per riprenderlo dopo — ed è per questo che fino alla 0.2.0 non
 * era tracciato affatto. Ma un processo non tracciato consuma RAM esattamente
 * come gli altri: senza questa Map il tetto di concorrenza sarebbe cieco su
 * metà dei processi che il server genera.
 *
 * Contiene solo ciò che serve a contare e a mostrare: niente stdout, niente
 * riferimento al child (che vive già nella chiusura della Promise).
 */
const jobsRun = new Map();

/**
 * Ultima sessione conclusa con successo per ogni progetto: cwd normalizzato -> session_id.
 *
 * Sta FUORI dalla Map dei job di proposito. pulisciJobVecchi() rimuove i job
 * conclusi dopo RETENZIONE_MS, e se il session_id vivesse dentro il job
 * sparirebbe con lui — cioè proprio l'informazione che vogliamo far
 * sopravvivere da una chat all'altra.
 *
 * A cosa serve: `--resume` riusa il contesto già costruito su quel progetto.
 * Sulla prima invocazione Claude Code esplora il codice da zero, ed è la voce
 * di costo e di tempo più pesante su un progetto grande. Ripartire dalla
 * sessione precedente la salta.
 */
const ultimaSessione = new Map();

/**
 * Circuito aperto, oppure null se si può procedere.
 * { tipo, dettaglio, apertoIl, riapreA }  — riapreA = null significa appiccicoso.
 */
let circuito = null;

/** Ultimo istante in cui è partito un processo. Serve a capire se siamo a freddo. */
let ultimaAttivita = 0;

/** Promise in attesa mentre un processo "riscalda" l'autenticazione, o null. */
let riscaldamentoInCorso = null;

/** Promise che si risolve dopo ms millisecondi. Usata come "corsia" del race. */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Da quanto un job deve essere concluso prima di essere rimosso dal registro. */
const RETENZIONE_MS = 10 * 60 * 1000;

/** Tetto massimo all'attesa di claude_wait: il valore lo sceglie il modello. */
const ATTESA_MAX_MS = 60 * 1000;

/**
 * Quante istanze di Claude Code possono coesistere, sommando start e run.
 *
 * Deliberatamente basso. Alzarlo è una riga; il costo di tenerlo basso è
 * un'attesa, il costo di tenerlo alto è una macchina congelata. Se servono
 * davvero tre lavori in parallelo, si cambia qui.
 */
const MAX_CONCORRENTI = 2;

/**
 * RAM libera sotto la quale non si avvia più nulla, in MB.
 *
 * Non è la RAM che servirà al nuovo processo: è il margine sotto il quale
 * avviarne uno rischia di far cominciare lo swap, che è il momento in cui il
 * sistema smette di rispondere. Meglio rifiutare con un messaggio leggibile
 * che accettare e non riuscire più a leggere niente.
 */
const SOGLIA_RAM_MB = 2000;

/**
 * Quanto attendere tra le due letture del tempo CPU per calcolarne il delta.
 * Vedi diagnosticaProcesso(): un solo campione non dice se il processo si sta
 * muovendo, servono due istanti separati.
 */
const CAMPIONE_CPU_MS = 700;

/**
 * Quanto resta aperto il circuito per un fallimento TRANSITORIO.
 *
 * Breve di proposito: la causa tipica (un rinnovo di token andato storto) si
 * risolve alla chiamata dopo. Un blocco lungo qui punirebbe l'utente per un
 * problema già passato. Serve solo a spezzare la raffica di retry immediati.
 */
const CIRCUITO_TRANSITORIO_MS = 60 * 1000;

/**
 * Ogni quanto si concede un tentativo di verifica quando il fallimento sembra
 * definitivo. Non è un'attesa che risolve il problema: è la frequenza con cui
 * si controlla se qualcuno l'ha risolto altrove. Vedi registraFallimento().
 */
const CIRCUITO_PERSISTENTE_MS = 5 * 60 * 1000;

/**
 * Dopo quanta inattività si considera "fredda" la prossima invocazione.
 *
 * Su un avvio a freddo può scattare il rinnovo del token. Sotto questa soglia
 * il token è stato quasi certamente già rinnovato da un processo precedente e
 * il lock non serve.
 */
const FREDDO_MS = 30 * 60 * 1000;

/**
 * Tetto al tempo in cui il lock di riscaldamento resta chiuso.
 *
 * Il lock andrebbe rilasciato quando l'autenticazione è risolta, ma quel momento
 * non è osservabile dall'esterno: con --output-format json non arriva nulla su
 * stdout fino alla fine. Si rilascia quindi al termine del job OPPURE allo
 * scadere di questo tetto, quello che viene prima — altrimenti un lavoro lungo
 * bloccherebbe tutti gli altri per tutta la sua durata.
 *
 * È un'euristica: copre il tempo di avvio, non garantisce che il rinnovo sia
 * concluso. Il caso che elimina — due processi lanciati insieme che partono
 * entrambi a freddo — è comunque quello che conta.
 */
const RISCALDAMENTO_MAX_MS = 45 * 1000;

// ---------------------------------------------------------------------------
// IDENTITÀ DEL PROGETTO
// ---------------------------------------------------------------------------

/**
 * Riduce un cwd a una chiave stabile.
 *
 * Senza questo passaggio "C:\\xampp\\htdocs\\lavanolo-workflow",
 * "C:/xampp/htdocs/lavanolo-workflow/" e "c:\\XAMPP\\htdocs\\lavanolo-workflow"
 * sarebbero tre progetti diversi per il server — e il guard non scatterebbe
 * proprio nei casi in cui serve, perché il modello non riscrive il percorso
 * carattere per carattere identico a ogni chiamata.
 *
 * Il lowercase è applicato SOLO su Windows: lì il filesystem è case-insensitive,
 * su Linux due percorsi che differiscono per maiuscole sono due directory
 * diverse e appiattirli sarebbe un bug.
 */
function normalizzaCwd(cwd) {
  const risolto = path.resolve(cwd);
  return isWindows ? risolto.toLowerCase() : risolto;
}

// ---------------------------------------------------------------------------
// UTILITÀ DI PROCESSO
// ---------------------------------------------------------------------------

/**
 * Termina un processo e TUTTI i suoi discendenti.
 *
 * Perché non basta child.kill(): la catena reale è
 *   Windows: cmd.exe -> claude.cmd -> node -> agente
 *   Unix:    claude -> node -> agente
 * In entrambi i casi `child` è solo il primo anello. Ucciderlo lascerebbe in vita
 * l'agente, che continuerebbe a lavorare e a consumare token senza più essere
 * raggiungibile.
 *
 * WINDOWS — taskkill con /T (tree, l'intero albero dei figli) e /F (force).
 *
 * UNIX — un PID negativo passato a process.kill() indica il PROCESS GROUP invece
 * del singolo processo. Funziona solo perché abbiamo lanciato con detached: true,
 * che rende il figlio capostipite di un gruppo suo; senza, -pid colpirebbe il
 * gruppo del server e ci uccideremmo da soli.
 *
 * L'errore è deliberatamente ignorato in entrambi i rami: se il processo è già
 * morto, taskkill fallisce e process.kill lancia ESRCH. È un fallimento privo di
 * conseguenze — l'obiettivo (quel processo non deve esistere) è già raggiunto.
 */
function uccidiAlbero(pid) {
  if (isWindows) {
    return new Promise((resolve) => {
      execFile("taskkill", ["/pid", String(pid), "/T", "/F"], () => resolve());
    });
  }

  // Su Unix l'operazione è sincrona: il segnale è consegnato subito. La Promise
  // esiste solo per mantenere identica la firma nei due rami, così chi chiama
  // fa await senza sapere su che sistema gira.
  return new Promise((resolve) => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // ESRCH: il gruppo non esiste più.
    }
    resolve();
  });
}

/**
 * Il processo con questo pid esiste ancora?
 *
 * Il segnale 0 non uccide niente: è una sonda. Il kernel esegue i controlli di
 * esistenza e permessi e poi non consegna nulla. Se il processo non c'è, lancia
 * ESRCH.
 *
 * LIMITE NOTO — il PID reuse. Il sistema riassegna i pid, e sotto carico il giro
 * può essere veloce: in teoria questo controllo può dire "vivo" di un pid che nel
 * frattempo è di un altro processo. Qui il rischio è basso, perché la Map vive
 * quanto il server e i pid vengono cancellati alla chiusura del figlio; diventerà
 * un problema reale quando il registro sarà persistito su disco e sopravviverà ai
 * riavvii. A quel punto servirà confermare l'identità (pgid su Unix, nome
 * immagine su Windows) e non solo l'esistenza.
 */
function processoVivo(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** execFile in versione Promise, con l'errore appiattito a stringa vuota. */
function eseguiComando(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true }, (err, stdout) => {
      resolve(err ? "" : String(stdout));
    });
  });
}

/**
 * Legge tempo CPU accumulato (secondi) e memoria residente (MB) di un pid.
 *
 * Unix: `ps -o time=,rss=` — il formato di time è [[gg-]hh:]mm:ss, rss è in KB.
 * Windows: PowerShell, perché tasklist non espone il tempo CPU e wmic è deprecato.
 *
 * Ritorna null se il processo non esiste o se il comando fallisce. Un null qui
 * non è un errore da propagare: è semplicemente un segnale in meno.
 */
async function misuraProcesso(pid) {
  if (isWindows) {
    const out = await eseguiComando("powershell", [
      "-NoProfile",
      "-Command",
      `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; ` +
        `if ($p) { "{0} {1}" -f $p.TotalProcessorTime.TotalSeconds, $p.WorkingSet64 }`,
    ]);
    const m = out.trim().split(/\s+/);
    if (m.length < 2) return null;
    return {
      cpuSec: parseFloat(m[0]) || 0,
      rssMB: Math.round(Number(m[1]) / 1048576),
    };
  }

  const out = await eseguiComando("ps", ["-o", "time=,rss=", "-p", String(pid)]);
  const m = out.trim().split(/\s+/);
  if (m.length < 2) return null;

  // "12:34:56" oppure "1-02:03:04". Si accumulano i campi da destra: secondi,
  // minuti, ore; il giorno, se c'è, arriva separato da un trattino.
  const [giorni, orario] = m[0].includes("-") ? m[0].split("-") : ["0", m[0]];
  const parti = orario.split(":").map(Number).reverse();
  const cpuSec =
    (parti[0] || 0) +
    (parti[1] || 0) * 60 +
    (parti[2] || 0) * 3600 +
    Number(giorni) * 86400;

  return { cpuSec, rssMB: Math.round(Number(m[1]) / 1024) };
}

/**
 * Ultimo istante in cui Claude Code ha scritto sul file di sessione del progetto.
 *
 * PERCHÉ SERVE: a un processo headless non si può chiedere "sei ancora attivo?".
 * Non è un demone, non ha un socket di controllo, e il suo stdin l'abbiamo già
 * chiuso passandogli il prompt. Non esiste un canale per interrogarlo.
 *
 * Però lascia tracce mentre lavora: Claude Code appende ogni turno a un file
 * .jsonl sotto ~/.claude/projects/<progetto-con-caratteri-sostituiti>/. Se quel
 * file cresce, l'agente sta producendo turni; se è fermo da minuti, o è piantato
 * o è dentro una singola operazione molto lunga.
 *
 * SI GUARDA IL PIÙ RECENTE DELLA CARTELLA, non un session_id specifico: durante
 * un job avviato senza --resume il session_id non lo conosciamo ancora — arriva
 * solo nel JSON finale. Il massimo mtime della directory aggira il problema.
 *
 * La regola di trasformazione del percorso in nome di cartella è ricavata per
 * osservazione, non documentata: se cambia, questa funzione ritorna null e si
 * perde un segnale diagnostico. Niente di più — nessun'altra logica ci dipende.
 */
function mtimeSessione(cwdOriginale) {
  try {
    const cartella = path.resolve(cwdOriginale).replace(/[^a-zA-Z0-9]/g, "-");
    const dir = path.join(os.homedir(), ".claude", "projects", cartella);
    if (!existsSync(dir)) return null;

    let massimo = 0;
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".jsonl")) continue;
      const m = statSync(path.join(dir, f)).mtimeMs;
      if (m > massimo) massimo = m;
    }
    return massimo || null;
  } catch {
    return null;
  }
}

/**
 * Raccoglie i tre segnali di liveness su un pid e li traduce in una diagnosi.
 *
 * Nessuno dei tre da solo basta:
 *   - esiste ma non dice se sta facendo qualcosa;
 *   - il delta CPU dice che sta calcolando, ma un tool call lungo può tenerlo
 *     occupato senza che produca turni;
 *   - il file di sessione dice che sta producendo turni, ma è fermo anche
 *     durante un'operazione legittima e lenta.
 * Incrociati distinguono i tre casi che contano: morto, piantato, lento.
 */
async function diagnosticaProcesso(pid, cwdOriginale) {
  if (!processoVivo(pid)) return { verdetto: "morto" };

  const a = await misuraProcesso(pid);
  await sleep(CAMPIONE_CPU_MS);
  const b = await misuraProcesso(pid);

  const deltaCpu = a && b ? b.cpuSec - a.cpuSec : null;
  const rssMB = b?.rssMB ?? a?.rssMB ?? null;

  const mtime = mtimeSessione(cwdOriginale);
  const fermoDaSec = mtime ? Math.round((Date.now() - mtime) / 1000) : null;

  let verdetto = "vivo";
  if (deltaCpu !== null && deltaCpu < 0.01) {
    verdetto = fermoDaSec !== null && fermoDaSec > 120 ? "sospetto_piantato" : "in_attesa";
  } else if (deltaCpu !== null) {
    verdetto = "al_lavoro";
  }

  return { verdetto, deltaCpu, rssMB, fermoDaSec };
}

/**
 * Cerca nel sistema processi Claude Code che NON abbiamo generato noi.
 *
 * Perché è nel conto: la RAM la consumano tutti, non solo i nostri. Un'istanza
 * lanciata a mano in un terminale, o rimasta orfana da un riavvio di Claude
 * Desktop, congela la macchina esattamente come una nostra.
 *
 * Perché è solo informativo: l'identificazione è per stringa nella command line,
 * quindi approssimativa, e soprattutto un processo che non abbiamo generato non è
 * nostro. Viene mostrato all'utente, mai ucciso d'iniziativa. Se serve ripulire,
 * lo si fa con claude_kill_all, che è esplicito e va chiesto.
 */
async function scansionaAltri() {
  const nostri = new Set([
    process.pid,
    ...[...jobs.values()].map((j) => j.pid),
    ...jobsRun.keys(),
  ]);

  const trovati = [];

  if (isWindows) {
    const out = await eseguiComando("powershell", [
      "-NoProfile",
      "-Command",
      "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*claude*' } | " +
        "ForEach-Object { \"{0}|{1}|{2}\" -f $_.ProcessId, $_.WorkingSetSize, $_.CommandLine }",
    ]);
    for (const riga of out.split(/\r?\n/)) {
      const [pid, ws, cmdline] = riga.split("|");
      const n = Number(pid);
      if (!n || nostri.has(n)) continue;
      if (!cmdline || cmdline.includes("claude-dispatch")) continue;
      trovati.push({ pid: n, rssMB: Math.round(Number(ws) / 1048576), comando: cmdline.slice(0, 80) });
    }
    return trovati;
  }

  const out = await eseguiComando("ps", ["-eo", "pid=,rss=,args="]);
  for (const riga of out.split("\n")) {
    const t = riga.trim();
    if (!t || !t.includes("claude")) continue;
    if (t.includes("claude-dispatch")) continue;
    const m = t.match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    const n = Number(m[1]);
    if (nostri.has(n)) continue;
    trovati.push({ pid: n, rssMB: Math.round(Number(m[2]) / 1024), comando: m[3].slice(0, 80) });
  }
  return trovati;
}

// ---------------------------------------------------------------------------
// MODO DI AUTENTICAZIONE
// ---------------------------------------------------------------------------

/**
 * Claude Code accetta più credenziali, e il server non ne sceglie nessuna: si
 * limita a osservare quale c'è. Serve a due cose diverse, ed è la seconda a
 * giustificare la funzione.
 *
 * 1. DARE IL CONSIGLIO GIUSTO. "Rifai il login" è un suggerimento sbagliato per
 *    chi si autentica con un token in ambiente — e non solo inutile: con una
 *    credenziale d'ambiente presente, il login salvato non viene nemmeno
 *    consultato, quindi rifarlo non cambia niente e fa perdere tempo.
 *
 * 2. DECIDERE SE SERVE IL LOCK DI RISCALDAMENTO. Il rinnovo del token OAuth
 *    esiste solo per il login salvato. Chi usa un token a vita lunga o una
 *    chiave API non attraversa quel percorso, e serializzare la prima chiamata
 *    a freddo sarebbe un costo senza contropartita.
 *
 * PRECEDENZA: le variabili d'ambiente prevalgono sul login salvato. Questa
 * funzione riflette quell'ordine, ma resta un'inferenza dall'esterno: la
 * risposta autorevole la dà `/status` dentro una sessione interattiva.
 *
 * Nota su ciò che il server vede davvero: solo il proprio `process.env`, cioè
 * quello che Claude Desktop gli ha passato. Una variabile esportata nella tua
 * shell NON compare qui, ed è esattamente il motivo per cui va messa nel campo
 * "env" della configurazione.
 */
function rilevaModoAuth() {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    return {
      modo: "token",
      etichetta: "token a vita lunga (CLAUDE_CODE_OAUTH_TOKEN)",
      rinnovaToken: false,
    };
  }

  if (process.env.ANTHROPIC_API_KEY) {
    return {
      modo: "apikey",
      etichetta: "chiave API (ANTHROPIC_API_KEY)",
      rinnovaToken: false,
    };
  }

  // Nessuna credenziale nell'ambiente: resta il login salvato su disco.
  // Se ne verifica solo l'esistenza — il contenuto non ci riguarda, e su alcune
  // piattaforme può non essere nemmeno un file (su macOS può stare nel
  // portachiavi). L'assenza del file quindi non prova l'assenza di un login.
  const percorso = path.join(os.homedir(), ".claude", ".credentials.json");
  const presente = existsSync(percorso);

  return {
    modo: presente ? "login" : "incerto",
    etichetta: presente
      ? "login salvato (rinnovo automatico del token)"
      : "nessuna credenziale visibile nell'ambiente del server",
    // Nel dubbio si assume il percorso che richiede la protezione: un lock
    // inutile costa qualche secondo, la corsa sul rinnovo costa un errore.
    rinnovaToken: true,
    percorso,
    presente,
  };
}

// ---------------------------------------------------------------------------
// CLASSIFICAZIONE DEI FALLIMENTI
// ---------------------------------------------------------------------------

/**
 * Codici strutturati emessi da Claude Code in modalità non interattiva.
 * Vanno preferiti al confronto testuale: non cambiano con la formulazione
 * del messaggio.
 */
const CODICI_PERSISTENTI = ["authentication_failed", "oauth_org_not_allowed"];

/**
 * Stati che NESSUNA attesa risolve: serve un intervento umano.
 *
 * Il primo della lista è il più importante per questo server. È il messaggio dei
 * contesti in background e SDK, dove il controllo interattivo del login non gira
 * prima della richiesta — cioè esattamente un processo lanciato via spawn da qui.
 * Nota che contiene "apiKey" in camelCase: cercare "api key" con lo spazio non lo
 * intercetterebbe.
 */
const PATTERN_PERSISTENTI = [
  "could not resolve authentication method",
  "expected one of apikey",
  "not logged in",
  "login expired",
  "oauth token revoked",
  "oauth token has expired",
  "does not meet scope requirement",
  "apikeyhelper script is failing",
  "organization has been disabled",
  "disabled api key authentication",
  "disabled claude subscription access",
  "invalid api key",
  "401 invalid authentication credentials",
  // Forma non interattiva di "Login expired": le credenziali salvate sono già
  // state cancellate, quindi è uno stato definitivo nonostante il verbo al
  // passato faccia pensare a un inciampo.
  "failed to authenticate",
  "session expired and could not be refreshed",
  // Due formulazioni della stessa condizione, a seconda di dove compare.
  "rejected the session token",
  "session token rejected",
];

/**
 * Fallimenti che un comando ESTERNO può risolvere senza rifare il login a
 * Claude Code — tipicamente il rinnovo di credenziali di un provider cloud.
 * Ha senso riprovare dopo poco: l'utente può averlo appena eseguito.
 */
const PATTERN_TRANSITORI = [
  "credentials expired or invalid",
  "aws authentication failed",
  "default-chain credential resolve timed out",
];

/** Limiti d'uso: si sbloccano da soli, spesso a un orario indicato nel messaggio. */
const PATTERN_QUOTA = [
  "credit balance is too low",
  "hit your session limit",
  "hit your weekly limit",
  "hit your opus limit",
  "usage credits required",
];

/**
 * Classifica un fallimento. Ritorna null se non è una causa nota.
 *
 * L'ordine dei controlli conta: "login expired" e "failed to authenticate"
 * descrivono la stessa situazione da due surface diverse, ma la prima è lo stato
 * definitivo e la seconda può essere un inciampo passeggero. Il persistente va
 * valutato per primo, altrimenti un caso senza uscita verrebbe trattato come
 * transitorio e riprovato a vuoto ogni minuto.
 */
function classificaFallimento(testo, risultatoJson) {
  const t = String(testo || "").toLowerCase();

  const codice = risultatoJson?.error_code ?? risultatoJson?.subtype ?? "";
  if (CODICI_PERSISTENTI.includes(codice)) {
    return { tipo: "persistente", dettaglio: `codice ${codice}` };
  }

  const trova = (lista) => lista.find((p) => t.includes(p));

  const p = trova(PATTERN_PERSISTENTI);
  if (p) return { tipo: "persistente", dettaglio: estraiRiga(testo, p) };

  const q = trova(PATTERN_QUOTA);
  if (q) return { tipo: "quota", dettaglio: estraiRiga(testo, q) };

  const tr = trova(PATTERN_TRANSITORI);
  if (tr) return { tipo: "transitorio", dettaglio: estraiRiga(testo, tr) };

  return null;
}

/** Isola la riga che contiene il pattern, per non riversare tutto lo stderr. */
function estraiRiga(testo, pattern) {
  const riga = String(testo)
    .split(/\r?\n/)
    .find((r) => r.toLowerCase().includes(pattern));
  return (riga || String(testo)).trim().slice(0, 300);
}

/**
 * Apre il circuito. Chiamata dai rami di fallimento, mai su un esito riuscito:
 * un output andato a buon fine può parlare di autenticazione senza esserne
 * vittima (per esempio se hai chiesto all'agente di sistemare proprio quello).
 */
function registraFallimento(testo, risultatoJson) {
  const esito = classificaFallimento(testo, risultatoJson);
  if (!esito) return;

  // PERCHÉ ANCHE IL PERSISTENTE SI RIAPRE.
  // Un circuito chiuso per sempre sarebbe corretto solo se la classificazione
  // fosse infallibile. Non lo è: la corsa sul rinnovo del token descritta in
  // testa al file non ha un messaggio proprio e può presentarsi con le stesse
  // parole di un login davvero scaduto. Bloccare fino a un intervento manuale
  // punirebbe una condizione che si sarebbe risolta da sola.
  //
  // Il compromesso è una riapertura lenta: si concede UN tentativo di verifica
  // ogni CIRCUITO_PERSISTENTE_MS. Se il problema è reale, quel tentativo
  // fallisce e richiude il circuito — costo: uno spawn ogni cinque minuti.
  // Se era spurio, il servizio riprende da solo.
  const durata =
    esito.tipo === "persistente" || esito.tipo === "quota"
      ? CIRCUITO_PERSISTENTE_MS
      : CIRCUITO_TRANSITORIO_MS;

  circuito = {
    tipo: esito.tipo,
    dettaglio: esito.dettaglio,
    apertoIl: Date.now(),
    riapreA: Date.now() + durata,
  };
}

/**
 * Ritorna il testo del rifiuto se il circuito è aperto, altrimenti null.
 *
 * Come per il tetto di concorrenza, il messaggio è parte del meccanismo: deve
 * dire a chiare lettere che non si riprova, altrimenti il modello ritenta e il
 * circuito serve a poco.
 */
function controllaCircuito() {
  if (!circuito) return null;

  if (Date.now() > circuito.riapreA) {
    circuito = null; // scaduto: si concede un tentativo di verifica sul campo
    return null;
  }

  const base = `RIFIUTATO — ${
    circuito.tipo === "quota" ? "limite d'uso raggiunto" : "problema di autenticazione"
  }.\n\nDettaglio: ${circuito.dettaglio}\n\n`;

  if (circuito.tipo === "quota") {
    return (
      base +
      `Il limite si sblocca da solo; se il messaggio indica un orario di reset, è quello. ` +
      `NON riprovare prima: ogni tentativo fallisce allo stesso modo. Riferisci all'utente.`
    );
  }

  if (circuito.tipo === "transitorio") {
    const fra = Math.ceil((circuito.riapreA - Date.now()) / 1000);
    return (
      base +
      `Sembra un inciampo passeggero, tipicamente un rinnovo di token. ` +
      `NON riprovare subito: i prossimi ${fra}s verrebbero rifiutati senza nemmeno avviare un processo. ` +
      `Riferisci all'utente e riprova dopo, oppure verifica subito con claude_status(riprova_auth: true).`
    );
  }

  const fraMin = Math.max(1, Math.ceil((circuito.riapreA - Date.now()) / 60000));
  return (
    base +
    `Quasi certamente non si risolve da solo. NON riprovare e non usare altri strumenti ` +
    `di claude-dispatch (un tentativo di verifica sarà consentito tra ${fraMin} min, ma ` +
    `fallirà allo stesso modo se nel frattempo non è cambiato nulla).\n\n` +
    consiglioAuth()
  );
}

/**
 * Il rimedio da proporre, scelto in base alla credenziale effettivamente in uso.
 *
 * Il caso che rende necessaria questa distinzione è il secondo: con una
 * credenziale nell'ambiente, il login salvato non viene consultato affatto.
 * Suggerire "rifai il login" manderebbe l'utente a fare un'operazione che non
 * tocca la credenziale che sta davvero fallendo.
 */
function consiglioAuth() {
  const auth = rilevaModoAuth();
  const testa = `Credenziale attualmente vista dal server: ${auth.etichetta}.\n\n`;

  if (auth.modo === "token") {
    return (
      testa +
      `Riferisci all'utente: il token è probabilmente scaduto o revocato. Va rigenerato da ` +
      `terminale con "claude setup-token" e sostituito nel campo "env" di ` +
      `claude_desktop_config.json, poi va riavviato Claude Desktop.\n` +
      `ATTENZIONE: rifare il login con "claude" NON risolve finché la variabile è presente, ` +
      `perché la credenziale d'ambiente ha la precedenza sul login salvato.`
    );
  }

  if (auth.modo === "apikey") {
    return (
      testa +
      `Riferisci all'utente: la chiave API è stata rifiutata. Va verificata o rigenerata nella ` +
      `Console, e sostituita nel campo "env" di claude_desktop_config.json.\n` +
      `ATTENZIONE: rifare il login con "claude" NON risolve finché ANTHROPIC_API_KEY è presente, ` +
      `perché ha la precedenza sul login salvato. Per passare all'abbonamento va rimossa dal ` +
      `campo "env".`
    );
  }

  // login o incerto: entrambe le vie sono aperte, si presentano tutte e due.
  return (
    testa +
    `Riferisci all'utente. Due vie, in ordine di robustezza:\n` +
    `1. TOKEN (consigliato per questo server): eseguire "claude setup-token" da terminale e ` +
    `mettere il valore nel campo "env" di claude_desktop_config.json come ` +
    `CLAUDE_CODE_OAUTH_TOKEN, poi riavviare Claude Desktop. Chi non usa il login salvato non ` +
    `attraversa mai il rinnovo automatico del token, che è la causa più comune di questo errore.\n` +
    `2. LOGIN: aprire un terminale, eseguire "claude" e completare l'accesso. Più semplice, ma ` +
    `il token andrà rinnovato periodicamente e il rinnovo può fallire proprio qui.\n\n` +
    `In entrambi i casi: una variabile esportata nella shell NON basta. Claude Desktop non ` +
    `lancia questo server da una shell, quindi né lui né i suoi figli la ereditano — deve stare ` +
    `nel campo "env" della configurazione.\n\n` +
    `Dopo aver risolto, chiamare claude_status(riprova_auth: true) per riabilitare subito gli avvii.`
  );
}

// ---------------------------------------------------------------------------
// LOCK DI RISCALDAMENTO
// ---------------------------------------------------------------------------

/**
 * Serializza la PRIMA invocazione dopo un periodo di inattività.
 *
 * Il problema: su un avvio a freddo Claude Code può dover rinnovare il token
 * OAuth e riscrivere il file di credenziali. Due processi lanciati insieme in
 * quel momento corrono sullo stesso rinnovo — uno ruota il token, l'altro resta
 * con quello vecchio. È uno scenario che il dispatch crea perché lancia in
 * parallelo, e che un utente al terminale non incontra mai.
 *
 * Ritorna una funzione di rilascio se il chiamante ha preso il lock, altrimenti
 * null (o dopo aver atteso che il precedente lo liberasse).
 */
async function attendiRiscaldamento() {
  // Chi non usa il login salvato non attraversa il rinnovo del token: non c'è
  // nessuna corsa da evitare, e serializzare sarebbe un costo puro.
  if (!rilevaModoAuth().rinnovaToken) return null;

  if (riscaldamentoInCorso) {
    // Qualcuno sta già riscaldando: si aspetta e si parte a caldo.
    await riscaldamentoInCorso;
    return null;
  }

  if (Date.now() - ultimaAttivita < FREDDO_MS) return null;

  let sblocca;
  riscaldamentoInCorso = new Promise((r) => { sblocca = r; });

  // Rete di sicurezza: se il chiamante dimentica di rilasciare (o muore in un
  // ramo non previsto), il lock si apre comunque e non blocca il server per
  // sempre. Un lock senza scadenza è un deadlock in attesa di succedere.
  const salvagente = setTimeout(() => {
    riscaldamentoInCorso = null;
    sblocca();
  }, RISCALDAMENTO_MAX_MS);

  return () => {
    clearTimeout(salvagente);
    riscaldamentoInCorso = null;
    sblocca();
  };
}

// ---------------------------------------------------------------------------
// CONTABILITÀ DEI LAVORI ATTIVI
// ---------------------------------------------------------------------------

/**
 * Tutti i lavori vivi generati da noi, di entrambe le vie.
 *
 * Ha anche un effetto collaterale voluto: un job marcato "running" il cui
 * processo è scomparso senza che scattasse "close" viene chiuso qui. Un registro
 * che mente è peggio di nessun registro — bloccherebbe il tetto di concorrenza
 * con posti occupati da fantasmi, e nessuna delle domande che facciamo
 * all'utente avrebbe senso.
 */
function lavoriAttivi() {
  const elenco = [];

  for (const job of jobs.values()) {
    if (job.stato !== "running") continue;

    if (!processoVivo(job.pid)) {
      job.stato = "error";
      job.risultato = "Processo scomparso senza evento di chiusura.";
      job.finitoIl = Date.now();
      job.risolvi?.(); // sblocca chi è in attesa su claude_wait
      continue;
    }

    elenco.push({
      origine: "start",
      job_id: job.id,
      pid: job.pid,
      cwd: job.cwd,
      cwdOriginale: job.cwdOriginale,
      secondi: Math.round((Date.now() - job.avviatoIl) / 1000),
    });
  }

  for (const [pid, r] of jobsRun) {
    if (!processoVivo(pid)) {
      jobsRun.delete(pid);
      continue;
    }
    elenco.push({
      origine: "run",
      job_id: null,
      pid,
      cwd: r.cwd,
      cwdOriginale: r.cwdOriginale,
      secondi: Math.round((Date.now() - r.avviatoIl) / 1000),
    });
  }

  return elenco;
}

/** Il job in corso su questo progetto, se c'è. Solo claude_start: run non è riprendibile. */
function jobAttivoSuProgetto(cwdNorm) {
  return lavoriAttivi().find((l) => l.origine === "start" && l.cwd === cwdNorm) ?? null;
}

function formattaAttivi(elenco) {
  if (!elenco.length) return "(nessun lavoro attivo)";
  return elenco
    .map(
      (l) =>
        `- [${l.origine}] ${l.job_id ?? `pid ${l.pid}`} · ${l.cwdOriginale} · da ${l.secondi}s`
    )
    .join("\n");
}

/**
 * Lo strato 1 della difesa: il tetto rigido.
 *
 * Ritorna null se si può procedere, altrimenti il testo del rifiuto.
 *
 * IL TESTO CONTA QUANTO IL CONTROLLO. Un rifiuto che somiglia a un guasto invita
 * il modello a ritentare, ed è esattamente il ciclo che questo tetto esiste per
 * spezzare. Per questo il messaggio dice a chiare lettere di non riprovare e
 * indica cosa fare invece.
 */
function controllaCapacita() {
  const attivi = lavoriAttivi();

  if (attivi.length >= MAX_CONCORRENTI) {
    return (
      `RIFIUTATO — limite di concorrenza raggiunto: ${attivi.length} istanze attive su ${MAX_CONCORRENTI}.\n\n` +
      formattaAttivi(attivi) +
      `\n\nNON riprovare ad avviare: il tentativo verrebbe rifiutato di nuovo. ` +
      `Mostra questo elenco all'utente e chiedi se preferisce attendere ` +
      `(claude_wait sul job_id indicato) o terminare un lavoro (claude_kill).`
    );
  }

  const liberaMB = Math.round(os.freemem() / 1048576);
  if (liberaMB < SOGLIA_RAM_MB) {
    return (
      `RIFIUTATO — memoria insufficiente: ${liberaMB} MB liberi, soglia ${SOGLIA_RAM_MB} MB.\n\n` +
      formattaAttivi(attivi) +
      `\n\nAvviare un'altra istanza rischia di bloccare la macchina. NON riprovare. ` +
      `Riferisci all'utente e attendi istruzioni: può liberare memoria, terminare un lavoro ` +
      `con claude_kill, oppure usare claude_status per vedere anche le istanze non gestite da qui.`
    );
  }

  return null;
}

/**
 * Rimuove dal registro i job conclusi da più di RETENZIONE_MS.
 *
 * Senza questo la Map crescerebbe indefinitamente, trattenendo anche l'intero
 * stdout di ogni job.
 *
 * È cleanup OPPORTUNISTICO: viene invocato all'avvio di un nuovo job invece che
 * da un timer ricorrente. Se non si lanciano job la memoria non cresce, quindi
 * non c'è nulla da pulire — e si evita un setInterval che vivrebbe per sempre.
 *
 * Nota: il session_id NON si perde qui, perché vive in `ultimaSessione`, che è
 * indicizzata per progetto e non per job.
 */
function pulisciJobVecchi() {
  const ora = Date.now();
  for (const [id, job] of jobs) {
    if (job.stato !== "running" && ora - job.finitoIl > RETENZIONE_MS) {
      jobs.delete(id);
    }
  }
}

// ---------------------------------------------------------------------------
// ESECUZIONE DI CLAUDE CODE
// ---------------------------------------------------------------------------

/**
 * Avvia un lavoro in background e ritorna SUBITO il suo id.
 *
 * Contratto opposto a eseguiClaude(): quella attende e ritorna il risultato,
 * questa non attende e ritorna una maniglia.
 *
 * I controlli di capacità e di conflitto NON stanno qui ma nell'handler dello
 * strumento. Motivo: possono produrre esiti che non sono né un successo né un
 * errore — una domanda all'utente — e questa funzione ha solo due vie d'uscita,
 * un id o un throw. Costringere una domanda dentro un throw la farebbe leggere
 * al modello come un guasto da ritentare.
 */
function avviaClaude(prompt, cwd, sessionId) {
  if (!existsSync(cwd)) throw new Error(`Directory inesistente: ${cwd}`);
  pulisciJobVecchi();

  const id = randomUUID();

  // -p          = modalità headless (print): esegue e termina, senza TUI
  // --output-format json = risposta strutturata con result, session_id, costo
  // --resume    = riprende una sessione esistente, riusandone il contesto
  //               (evita di ripagare l'esplorazione del progetto a ogni giro)
  const args = ["-p", "--output-format", "json"];
  if (sessionId) args.push("--resume", sessionId);

  // Su Windows OPZIONI_SPAWN porta shell: true, che aprirebbe la porta alla
  // command injection. Qui non c'è superficie: gli argomenti sono costanti
  // scritte sopra, e il prompt (l'unico dato variabile e potenzialmente ostile)
  // non passa dalla riga di comando — viaggia su stdin, vedi in fondo.
  const child = spawn(COMANDO_CLAUDE, args, { cwd, ...OPZIONI_SPAWN });

  const cwdNorm = normalizzaCwd(cwd);

  const job = {
    id,
    child,
    // Il pid è copiato, non letto da child.pid al bisogno: a processo terminato
    // child.pid diventa undefined, e serve ancora per diagnosticare a posteriori.
    pid: child.pid,
    cwd: cwdNorm,          // chiave per i confronti
    cwdOriginale: cwd,     // per i messaggi all'utente e per mtimeSessione()
    sessionId: sessionId ?? null,
    stdout: "",
    stderr: "",
    stato: "running", // "running" | "done" | "error"
    risultato: null,
    avviatoIl: Date.now(),
  };

  /**
   * Promise che si risolve quando il job termina, comunque vada.
   *
   * Non rigetta MAI, ed è deliberato: qui l'errore non è un'eccezione da
   * propagare ma uno STATO del job, che chi attende deve poter leggere.
   * Chi fa await vuole solo sapere "è finito"; il come si legge in job.stato.
   */
  job.donePromise = new Promise((resolve) => {
    // Il resolver è conservato sul job perché la fine non arriva sempre da un
    // evento del figlio: lavoriAttivi() può accorgersi che il processo è
    // scomparso senza "close", e deve poter sbloccare chi sta in claude_wait.
    job.risolvi = resolve;

    // I chunk sono Buffer (byte grezzi), non stringhe: vanno convertiti.
    // Possono spezzarsi a metà riga, quindi qui ci si limita ad accumulare.
    child.stdout.on("data", (c) => { job.stdout += c.toString(); });
    child.stderr.on("data", (c) => { job.stderr += c.toString(); });

    // "error" = il processo non è MAI partito (eseguibile assente, cwd
    // inesistente, permessi). Diverso da "è partito ed è andato male".
    child.on("error", (err) => {
      job.stato = "error";
      job.risultato = `Avvio fallito: ${err.message}`;
      job.finitoIl = Date.now();
      resolve();
    });

    // "close" = il processo è terminato. Il codice di uscita dice come.
    child.on("close", (code) => {
      if (code === 0) {
        try {
          job.risultato = JSON.parse(job.stdout);
          job.stato = "done";
          // Da qui in poi il progetto ha un contesto riprendibile.
          if (job.risultato?.session_id) {
            ultimaSessione.set(cwdNorm, job.risultato.session_id);
          }
          // Uscita pulita non significa esito riuscito: Claude Code può
          // terminare con codice 0 e riportare il fallimento dentro il JSON.
          if (job.risultato?.is_error) {
            registraFallimento(String(job.risultato.result ?? ""), job.risultato);
          }
        } catch {
          // Capita se claude stampa qualcosa che non è JSON: un avviso, una
          // richiesta di login. Meglio riportare i primi caratteri che lasciare
          // esplodere l'eccezione dentro la Promise.
          job.stato = "error";
          job.risultato = `Output non JSON: ${job.stdout.slice(0, 300)}`;
          registraFallimento(job.stdout + job.stderr, null);
        }
      } else {
        job.stato = "error";
        job.risultato = `Exit ${code}: ${job.stderr.slice(0, 500)}`;
        // Anche stdout: con --output-format json un errore riconosciuto arriva
        // spesso dentro il campo "result" del JSON, non su stderr.
        registraFallimento(job.stderr + job.stdout, null);
      }
      job.finitoIl = Date.now();
      resolve();
    });
  });

  // Un 'error' non gestito su uno stream fa throw e porta giù l'INTERO processo
  // MCP, non solo questo job. Tipicamente EPIPE: il figlio è morto prima che
  // finissimo di scrivere. Non serve reagire — lo stato reale arriva da 'close'.
  child.stdin.on("error", () => {});

  // Il prompt viaggia su stdin, non come argomento: è testo lungo, pieno di
  // virgolette e a capo, e qualunque escaping per la riga di comando sarebbe
  // fragile. Su stdin la shell non lo tocca nemmeno.
  child.stdin.write(prompt);

  // end() NON è facoltativo: chiudere lo stream è ciò che segnala "messaggio
  // finito, tocca a te". Senza, claude resta in attesa di altro input per
  // sempre, "close" non arriva mai e il job resta appeso senza motivo apparente.
  child.stdin.end();

  jobs.set(id, job);
  return id;
}

/**
 * Esegue un prompt e ATTENDE il risultato. Per compiti brevi.
 *
 * Contrariamente ad avviaClaude(), qui il timeout sta sul processo: non essendoci
 * modo di richiamare il lavoro dopo, se supera il tetto va ucciso, altrimenti la
 * chiamata non ritornerebbe mai e la conversazione resterebbe bloccata.
 * (Claude Code headless non ha un timeout proprio: un agente piantato gira
 * finché qualcuno non lo ferma.)
 *
 * NOVITÀ 0.3.0: il processo viene registrato in `jobsRun` per tutta la sua vita.
 * Non serve a riprenderlo — serve a farlo esistere agli occhi del tetto di
 * concorrenza e di claude_status.
 */
function eseguiClaude(prompt, cwd, sessionId, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    if (!existsSync(cwd)) {
      return reject(new Error(`Directory inesistente: ${cwd}`));
    }

    const cwdNorm = normalizzaCwd(cwd);

    const args = ["-p", "--output-format", "json"];
    if (sessionId) args.push("--resume", sessionId);

    const child = spawn(COMANDO_CLAUDE, args, { cwd, ...OPZIONI_SPAWN });
    const pid = child.pid;

    jobsRun.set(pid, { cwd: cwdNorm, cwdOriginale: cwd, avviatoIl: Date.now() });

    // La cancellazione dal registro deve avvenire su OGNI via d'uscita, e va
    // isolata in un solo punto: dimenticarla anche in un ramo solo significa un
    // posto occupato per sempre nel conteggio, e dopo MAX_CONCORRENTI errori il
    // server si autoblocca senza che nulla stia effettivamente girando.
    const deregistra = () => jobsRun.delete(pid);

    let stdout = "";
    let stderr = "";

    // Stesso principio del flag job.ucciso in claude_kill: chi reagisce a un
    // evento deve poter sapere che l'evento è stato provocato di proposito.
    let scaduto = false;

    const timer = setTimeout(async () => {
      scaduto = true;
      // Non child.kill(): `child` è solo il primo anello della catena, e
      // ucciderlo lascerebbe in vita l'agente sottostante.
      await uccidiAlbero(pid);
      deregistra();
      reject(new Error(`Timeout dopo ${timeoutMs / 1000}s`));
    }, timeoutMs);

    child.stdout.on("data", (c) => { stdout += c.toString(); });
    child.stderr.on("data", (c) => { stderr += c.toString(); });

    // clearTimeout in OGNI via d'uscita: un timer lasciato armato ucciderebbe
    // un processo già terminato (o, peggio, un PID nel frattempo riciclato).
    child.on("error", (err) => {
      clearTimeout(timer);
      deregistra();
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      deregistra();
      if (scaduto) return; // il reject corretto lo emette il timer
      if (code !== 0) {
        registraFallimento(stderr + stdout, null);
        return reject(new Error(`Exit ${code}: ${stderr}`));
      }
      try {
        const r = JSON.parse(stdout);
        if (r?.session_id) ultimaSessione.set(cwdNorm, r.session_id);
        // Uscita pulita non significa esito riuscito: Claude Code può terminare
        // con codice 0 e riportare il fallimento dentro il JSON.
        if (r?.is_error) registraFallimento(String(r.result ?? ""), r);
        resolve(r);
      } catch {
        registraFallimento(stdout + stderr, null);
        reject(new Error(`Output non JSON: ${stdout.slice(0, 300)}`));
      }
    });

    // Vedi avviaClaude(): senza questo handler un EPIPE su stdin abbatte il
    // server MCP intero.
    child.stdin.on("error", () => {});
    child.stdin.write(prompt);
    child.stdin.end();
  });
}

// ---------------------------------------------------------------------------
// SERVER E STRUMENTI
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: "claude-dispatch",
  version: "0.4.0",
});

/**
 * NOTA SULLE DESCRIPTION
 * Non sono documentazione per l'umano: sono l'unica cosa che il modello legge
 * per decidere SE e QUANDO usare uno strumento. Una description vaga produce
 * un tool ignorato o usato a sproposito.
 *
 * Nella 0.3.0 portano anche il protocollo di cortesia: guardare claude_status
 * prima di avviare, e non ritentare dopo un rifiuto. È lo strato 3 della difesa
 * — quello che riduce la frequenza con cui gli strati 1 e 2 devono intervenire.
 */

server.registerTool(
  "claude_start",
  {
    title: "Avvia Claude Code",
    description:
      "Avvia un lavoro in background su Claude Code e restituisce subito un job_id. " +
      "Non attende il completamento: usare claude_wait con quel job_id per ottenere il risultato. " +
      "Adatto a compiti lunghi; per richieste brevi usare claude_run.\n" +
      "PRIMA di chiamarlo, chiamare claude_status: ogni istanza di Claude Code occupa centinaia di MB " +
      "e il numero di istanze contemporanee è limitato. Se esiste già un lavoro sullo stesso progetto, " +
      "usare claude_wait su quel job_id invece di avviarne un altro.\n" +
      "Se la risposta contiene DECISIONE RICHIESTA, non avviare nulla: riportare le opzioni all'utente " +
      "e richiamare questo strumento con il parametro mode scelto da lui. " +
      "Se la risposta contiene RIFIUTATO, non ritentare in nessun caso.",
    inputSchema: {
      // inputSchema NON è uno z.object(): è un oggetto semplice le cui proprietà
      // sono schemi Zod. L'SDK ci costruisce sopra il JSON Schema.
      prompt: z.string().describe("Il prompt da eseguire"),
      cwd: z.string().describe("Directory del progetto"),
      session_id: z.string().optional().describe("ID sessione da riprendere, se si continua un lavoro precedente"),
      mode: z
        .enum(["wait", "restart", "resume", "fresh"])
        .optional()
        .describe(
          "Scelta dell'utente in caso di conflitto. wait = attendi il lavoro già in corso; " +
            "restart = termina quello in corso su questo progetto e riparti; " +
            "resume = riprendi la sessione precedente del progetto; " +
            "fresh = parti da una sessione nuova. Omettere alla prima chiamata: " +
            "se serve una scelta, lo strumento la chiede."
        ),
    },
  },
  // I parametri arrivano GIÀ VALIDATI da Zod: se il tipo non corrisponde, la
  // chiamata è respinta prima di entrare qui.
  async ({ prompt, cwd, session_id, mode }) => {
    try {
      if (!existsSync(cwd)) {
        return { content: [{ type: "text", text: `Directory inesistente: ${cwd}` }], isError: true };
      }

      const cwdNorm = normalizzaCwd(cwd);

      // --- CONFLITTO 1: un lavoro è già vivo su questo progetto -------------
      //
      // Va chiesto, non deciso. Ma soprattutto: le due opzioni sono solo due.
      // "Riusare" il processo in corso non è tra queste, e non per una scelta di
      // design: un processo headless ha già lo stdin chiuso, non esiste modo di
      // infilargli dentro un secondo prompt. O si aspetta che finisca, o lo si
      // interrompe.
      const attivo = jobAttivoSuProgetto(cwdNorm);

      if (attivo) {
        if (mode !== "wait" && mode !== "restart") {
          return {
            content: [{
              type: "text",
              text:
                `DECISIONE RICHIESTA — c'è già un lavoro in corso su ${attivo.cwdOriginale}.\n` +
                `job_id: ${attivo.job_id} · attivo da ${attivo.secondi}s\n\n` +
                `Opzioni da proporre all'utente:\n` +
                `- "wait": attendere questo lavoro (poi claude_wait con quel job_id)\n` +
                `- "restart": terminarlo e avviarne uno nuovo\n\n` +
                `NON avviare nulla ora. Chiedi all'utente e richiama claude_start con mode impostato. ` +
                `Nota: con "restart" il lavoro in corso viene interrotto a metà e può aver già ` +
                `modificato dei file — se il progetto è sotto git, conviene verificare git status dopo.`,
            }],
          };
        }

        if (mode === "wait") {
          return {
            content: [{
              type: "text",
              text: `Nessun nuovo avvio. Usa claude_wait con job_id ${attivo.job_id} (attivo da ${attivo.secondi}s).`,
            }],
          };
        }

        // mode === "restart"
        const job = jobs.get(attivo.job_id);
        if (job) {
          // Il flag va scritto PRIMA di uccidere: qualunque await restituisce il
          // controllo all'event loop, e in quella finestra "close" può già essere
          // scattato. (Stesso principio del flag `scaduto` in eseguiClaude.)
          job.ucciso = true;
          await uccidiAlbero(job.pid);
          // Si attende la chiusura effettiva prima di procedere: altrimenti il
          // posto risulterebbe ancora occupato e il tetto di concorrenza
          // rifiuterebbe l'avvio che abbiamo appena autorizzato.
          await Promise.race([job.donePromise, sleep(5000)]);
        }
      }

      // --- CONFLITTO 2: c'è una sessione precedente da riprendere? ----------
      //
      // Domanda diversa dalla prima, e va tenuta separata: qui non c'è nessun
      // processo vivo, c'è solo del contesto sul disco. "Riprendere" significa
      // --resume, non riattaccarsi a qualcosa.
      let sessioneDaUsare = session_id;

      if (!sessioneDaUsare) {
        const nota = ultimaSessione.get(cwdNorm);

        if (nota) {
          if (mode === "fresh") {
            sessioneDaUsare = undefined;
          } else if (mode === "resume" || mode === "restart" || mode === "wait") {
            sessioneDaUsare = nota;
          } else {
            return {
              content: [{
                type: "text",
                text:
                  `DECISIONE RICHIESTA — su ${cwd} esiste una sessione precedente (${nota}).\n\n` +
                  `Opzioni da proporre all'utente:\n` +
                  `- "resume": riprendere quel contesto (più veloce ed economico: ` +
                  `evita di riesplorare il progetto da zero)\n` +
                  `- "fresh": partire da una sessione pulita\n\n` +
                  `NON avviare nulla ora. Chiedi e richiama claude_start con mode impostato.`,
              }],
            };
          }
        }
      }

      // --- CIRCUITO E TETTO RIGIDO ------------------------------------------
      // Il circuito va per primo: costa nulla e copre il caso in cui avviare un
      // processo sarebbe soltanto uno spreco garantito.
      const aperto = controllaCircuito();
      if (aperto) {
        return { content: [{ type: "text", text: aperto }], isError: true };
      }

      // Poi il tetto, dopo che eventuali "restart" hanno già liberato il posto.
      const rifiuto = controllaCapacita();
      if (rifiuto) {
        return { content: [{ type: "text", text: rifiuto }], isError: true };
      }

      // Se siamo i primi a partire dopo una pausa lunga, si prende il lock: un
      // eventuale rinnovo di token deve avvenire una volta sola.
      const rilascia = await attendiRiscaldamento();
      ultimaAttivita = Date.now();

      const id = avviaClaude(prompt, cwd, sessioneDaUsare);

      if (rilascia) {
        // Rilascio alla fine del job o allo scadere del tetto, quello che viene
        // prima: un lavoro lungo non deve tenere fermi gli altri.
        const job = jobs.get(id);
        Promise.race([job.donePromise, sleep(RISCALDAMENTO_MAX_MS)]).then(rilascia);
      }

      const nota = sessioneDaUsare ? ` (ripresa sessione ${sessioneDaUsare})` : " (sessione nuova)";
      return { content: [{ type: "text", text: `Avviato. job_id: ${id}${nota}` }] };
    } catch (err) {
      return { content: [{ type: "text", text: err.message }], isError: true };
    }
  }
);

server.registerTool(
  "claude_run",
  {
    title: "Esegui prompt in Claude Code",
    description:
      "Invia un prompt a Claude Code in modalità headless sul progetto indicato e attende la risposta. " +
      "Restituisce il risultato e il session_id per continuare la conversazione. " +
      "Adatto a richieste brevi; per compiti lunghi usare claude_start.\n" +
      "Anche questo strumento occupa un posto nel limite di istanze contemporanee. " +
      "Se la risposta contiene RIFIUTATO, non ritentare: riferire all'utente.",
    inputSchema: {
      prompt: z.string().describe("Il prompt da eseguire"),
      cwd: z.string().describe("Directory del progetto"),
      session_id: z.string().optional().describe("ID sessione da riprendere, se si continua un lavoro precedente"),
      timeout_ms: z.number().optional().describe("Timeout in millisecondi prima di terminare il processo"),
      fresh: z
        .boolean()
        .optional()
        .describe("Se true ignora la sessione precedente del progetto e ne apre una nuova. Default: riprende."),
    },
  },
  async ({ prompt, cwd, session_id, timeout_ms, fresh }) => {
    try {
      if (!existsSync(cwd)) {
        return { content: [{ type: "text", text: `Directory inesistente: ${cwd}` }], isError: true };
      }

      const aperto = controllaCircuito();
      if (aperto) {
        return { content: [{ type: "text", text: aperto }], isError: true };
      }

      const rifiuto = controllaCapacita();
      if (rifiuto) {
        return { content: [{ type: "text", text: rifiuto }], isError: true };
      }

      // Il resume è il default: su un progetto grande la prima esplorazione è la
      // voce di costo dominante, e ripagarla a ogni chiamata breve è lo spreco
      // più facile da evitare. `fresh` resta la via d'uscita esplicita.
      const sessioneDaUsare = fresh ? undefined : session_id ?? ultimaSessione.get(normalizzaCwd(cwd));

      const rilascia = await attendiRiscaldamento();
      ultimaAttivita = Date.now();

      try {
        const r = await eseguiClaude(prompt, cwd, sessioneDaUsare, timeout_ms);
        return {
          content: [{
            type: "text",
            text: `session_id: ${r.session_id}\ncosto: $${r.total_cost_usd ?? "?"}\nturni: ${r.num_turns ?? "?"}\n\n${r.result}`,
          }],
        };
      } finally {
        // finally e non dopo il return: qui la via d'uscita per errore è
        // frequente (timeout, exit non zero), e un lock non rilasciato in quel
        // ramo bloccherebbe ogni avvio successivo fino al salvagente.
        rilascia?.();
      }
    } catch (err) {
      // isError segnala al modello che la risposta è un fallimento, invece di
      // lasciargliela interpretare come contenuto normale.
      return { content: [{ type: "text", text: `Errore: ${err.message}` }], isError: true };
    }
  }
);

server.registerTool(
  "claude_status",
  {
    title: "Stato delle istanze di Claude Code",
    description:
      "Elenca tutte le istanze di Claude Code attive: quelle avviate da questo server (con job_id, " +
      "progetto, durata e diagnosi di attività) e quelle presenti nel sistema ma avviate altrove. " +
      "Da chiamare prima di claude_start, e ogni volta che un lavoro sembra bloccato: distingue " +
      "un processo piantato da uno semplicemente lento.",
    inputSchema: {
      dettaglio: z
        .boolean()
        .optional()
        .describe("Se true misura CPU e memoria di ogni lavoro (richiede circa un secondo per lavoro)"),
      riprova_auth: z
        .boolean()
        .optional()
        .describe(
          "Se true riabilita gli avvii dopo un blocco per autenticazione o quota. " +
            "Usare solo dopo che l'utente ha confermato di aver risolto (login rifatto, token configurato, quota ripristinata)."
        ),
    },
  },
  async ({ dettaglio, riprova_auth }) => {
    let riabilitato = false;
    if (riprova_auth && circuito) {
      // Riapertura esplicita: il blocco persistente non scade da solo, ed è
      // giusto così — solo l'utente sa di aver fatto il login.
      circuito = null;
      riabilitato = true;
    }

    const miei = lavoriAttivi();
    const altri = await scansionaAltri();
    const liberaMB = Math.round(os.freemem() / 1048576);

    const righe = [];

    if (riabilitato) {
      righe.push("Blocco rimosso: gli avvii sono di nuovo consentiti.", "");
    } else if (circuito) {
      const da = Math.round((Date.now() - circuito.apertoIl) / 1000);
      const quando = circuito.riapreA
        ? `si riapre tra ${Math.max(0, Math.ceil((circuito.riapreA - Date.now()) / 1000))}s`
        : "non si riapre da solo: richiede un intervento dell'utente";
      righe.push(
        `AVVII BLOCCATI (${circuito.tipo}, da ${da}s) — ${quando}`,
        `Dettaglio: ${circuito.dettaglio}`,
        ""
      );
    }

    righe.push(
      `Autenticazione: ${rilevaModoAuth().etichetta}`,
      `RAM libera: ${liberaMB} MB (soglia di blocco: ${SOGLIA_RAM_MB} MB)`,
      `Istanze gestite da claude-dispatch: ${miei.length} / ${MAX_CONCORRENTI}`,
      ""
    );

    if (!miei.length) {
      righe.push("(nessun lavoro attivo avviato da qui)");
    } else {
      for (const l of miei) {
        let riga = `- [${l.origine}] ${l.job_id ?? `pid ${l.pid}`} · ${l.cwdOriginale} · da ${l.secondi}s`;
        if (dettaglio) {
          const d = await diagnosticaProcesso(l.pid, l.cwdOriginale);
          const pezzi = [`stato: ${d.verdetto}`];
          if (d.rssMB != null) pezzi.push(`RAM ${d.rssMB} MB`);
          if (d.fermoDaSec != null) pezzi.push(`ultimo turno ${d.fermoDaSec}s fa`);
          riga += `\n    ${pezzi.join(" · ")}`;
        }
        righe.push(riga);
      }
    }

    righe.push("", `Altre istanze trovate nel sistema: ${altri.length}`);
    if (altri.length) {
      // Sono informative: non le abbiamo generate noi, quindi non le tocchiamo
      // di iniziativa. Ma la RAM la consumano, e vanno viste.
      for (const a of altri) {
        righe.push(`- pid ${a.pid} · ${a.rssMB} MB · ${a.comando}`);
      }
      righe.push(
        "",
        "Queste NON sono state avviate da qui e non vengono terminate automaticamente. " +
          "Se l'utente conferma che sono residui, si possono chiudere con claude_kill_all."
      );
    }

    if (dettaglio) {
      righe.push(
        "",
        "Legenda: al_lavoro = CPU attiva; in_attesa = CPU ferma da poco (normale durante " +
          "un'operazione lunga); sospetto_piantato = CPU ferma e nessun turno scritto da oltre " +
          "due minuti; morto = il processo non esiste più."
      );
    }

    return { content: [{ type: "text", text: righe.join("\n") }] };
  }
);

server.registerTool(
  "claude_wait",
  {
    title: "Attendi risultato",
    description:
      "Attende il completamento di un lavoro avviato con claude_start. " +
      "Se il lavoro non è ancora finito entro hold_ms, restituisce lo stato 'in corso' " +
      "e va richiamato di nuovo con lo stesso job_id. " +
      "Se un lavoro sembra non finire mai, usare claude_status per capire se è piantato " +
      "invece di avviarne un altro.",
    inputSchema: {
      job_id: z.string().describe("ID restituito da claude_start"),
      hold_ms: z.number().optional().describe("Quanto attendere prima di rispondere comunque (default 30000, massimo 60000)"),
    },
  },
  async ({ job_id, hold_ms }) => {
    const job = jobs.get(job_id);

    if (!job) {
      // Possibile anche per un job reale: se è concluso da più di RETENZIONE_MS
      // il cleanup lo ha rimosso.
      return {
        content: [{ type: "text", text: `Nessun lavoro con id ${job_id}` }],
        isError: true,
      };
    }

    // IL CUORE DEL PATTERN.
    // Due promesse in gara: la fine del lavoro e un timer. Vince la più veloce.
    // Se il job finisce in 5s si prosegue a 5s; se ci mette mezz'ora si prosegue
    // comunque allo scadere dell'attesa, riportando "in corso".
    //
    // Il tetto serve perché hold_ms lo decide il modello: senza, una singola
    // chiamata potrebbe tenere la conversazione bloccata per minuti.
    const attesa = Math.min(hold_ms ?? 30000, ATTESA_MAX_MS);
    await Promise.race([job.donePromise, sleep(attesa)]);

    // Per un job concluso la durata è avvio -> fine. Usare Date.now() anche in
    // quel caso gonfierebbe il numero a ogni successiva chiamata su un job vecchio.
    const fine = job.stato === "running" ? Date.now() : job.finitoIl;
    const secondi = Math.round((fine - job.avviatoIl) / 1000);

    if (job.stato === "running") {
      // Il job RESTA nel registro: la chiamata finisce, il processo no.
      return {
        content: [{
          type: "text",
          text:
            `In corso da ${secondi}s. Richiama claude_wait con lo stesso job_id. ` +
            `NON avviare un nuovo lavoro: se il dubbio è che sia bloccato, usa claude_status.`,
        }],
      };
    }

    if (job.stato === "error") {
      // Una terminazione voluta non è un guasto: distinguerla evita che il
      // modello la interpreti come un fallimento da ritentare.
      const testo = job.ucciso
        ? `Terminato manualmente dopo ${secondi}s.`
        : `Fallito dopo ${secondi}s: ${job.risultato}`;
      return {
        content: [{ type: "text", text: testo }],
        isError: !job.ucciso,
      };
    }

    const r = job.risultato;
    return {
      content: [{
        type: "text",
        text: `Completato in ${secondi}s\nsession_id: ${r.session_id}\ncosto: $${r.total_cost_usd ?? "?"}\nturni: ${r.num_turns ?? "?"}\n\n${r.result}`,
      }],
    };
  }
);

server.registerTool(
  "claude_kill",
  {
    title: "Termina lavoro",
    description:
      "Termina forzatamente un lavoro avviato con claude_start. " +
      "Usare se un job resta bloccato o se il compito non serve più.",
    inputSchema: {
      job_id: z.string().describe("ID del lavoro da terminare"),
    },
  },
  async ({ job_id }) => {
    const job = jobs.get(job_id);
    if (!job) {
      return { content: [{ type: "text", text: `Nessun lavoro con id ${job_id}` }], isError: true };
    }
    if (job.stato !== "running") {
      // Non è un errore, è un'informazione.
      return { content: [{ type: "text", text: `Il lavoro è già in stato "${job.stato}".` }] };
    }

    // Il flag va scritto PRIMA di uccidere. Qualunque await restituisce il
    // controllo all'event loop, e in quella finestra il gestore "close" può già
    // essere stato eseguito: lo troverebbe undefined e il messaggio finale
    // sarebbe corretto solo a volte. Regola generale: se un flag serve a chi
    // reagisce a un evento, scrivilo prima di provocare l'evento.
    job.ucciso = true;
    await uccidiAlbero(job.pid);

    // Lo stato non viene forzato a mano: morto il capostipite scatta "close" con
    // codice diverso da zero, e la macchina a stati porta il job in "error" da sola.
    return {
      content: [{
        type: "text",
        text:
          `Terminato il lavoro ${job_id}. Il lavoro è stato interrotto a metà: ` +
          `può aver già modificato dei file nel progetto.`,
      }],
    };
  }
);

server.registerTool(
  "claude_kill_all",
  {
    title: "Termina tutte le istanze di Claude Code",
    description:
      "Pulizia di emergenza: termina TUTTE le istanze di Claude Code, comprese quelle non avviate " +
      "da questo server, se include_altri è true. Operazione distruttiva: usare solo su richiesta " +
      "esplicita dell'utente, mai di iniziativa e mai come modo per liberare posti dopo un RIFIUTATO.",
    inputSchema: {
      include_altri: z
        .boolean()
        .optional()
        .describe(
          "Se true termina anche i processi Claude Code non avviati da questo server (istanze aperte " +
            "a mano, residui di riavvii). Default false: si toccano solo i propri."
        ),
      conferma: z
        .literal("si")
        .describe("Deve valere esattamente 'si'. Serve a garantire che l'utente abbia acconsentito."),
    },
  },
  async ({ include_altri }) => {
    // La conferma è nello schema come literal: se manca o è diversa, Zod respinge
    // la chiamata prima di arrivare qui. È il modo più economico di rendere
    // impossibile un'invocazione distratta.
    const uccisi = [];

    for (const job of jobs.values()) {
      if (job.stato !== "running") continue;
      job.ucciso = true;
      await uccidiAlbero(job.pid);
      uccisi.push(`job ${job.id} (${job.cwdOriginale})`);
    }

    for (const [pid, r] of jobsRun) {
      await uccidiAlbero(pid);
      jobsRun.delete(pid);
      uccisi.push(`run pid ${pid} (${r.cwdOriginale})`);
    }

    if (include_altri) {
      const altri = await scansionaAltri();
      for (const a of altri) {
        // Attenzione: qui non passiamo per uccidiAlbero con -pid, perché questi
        // processi non li abbiamo lanciati noi e non sono capostipiti di un
        // gruppo nostro. Si colpisce il singolo pid.
        try {
          if (isWindows) {
            await eseguiComando("taskkill", ["/pid", String(a.pid), "/T", "/F"]);
          } else {
            process.kill(a.pid, "SIGKILL");
          }
          uccisi.push(`esterno pid ${a.pid}`);
        } catch {
          // Già morto, o senza permessi. Non è un motivo per fermare il resto.
        }
      }
    }

    return {
      content: [{
        type: "text",
        text: uccisi.length
          ? `Terminati ${uccisi.length} processi:\n${uccisi.map((u) => `- ${u}`).join("\n")}\n\n` +
            `I lavori interrotti possono aver lasciato file modificati a metà.`
          : "Nessun processo da terminare.",
      }],
    };
  }
);

// ---------------------------------------------------------------------------
// AVVIO
// ---------------------------------------------------------------------------

const transport = new StdioServerTransport();

// Unica riga di diagnostica all'avvio, su STDERR (mai stdout: corromperebbe il
// protocollo). Finisce nel file di log accanto alla configurazione di Claude
// Desktop, ed è la prima cosa da guardare quando "non parte niente": dice subito
// se il server vede una credenziale e quale.
{
  const auth = rilevaModoAuth();
  console.error(`[claude-dispatch 0.4.0] autenticazione: ${auth.etichetta}`);
  if (auth.modo === "incerto") {
    console.error(
      "[claude-dispatch] nessuna credenziale nell'ambiente e nessun file di login trovato. " +
        "Se Claude Code funziona da terminale ma non da qui, la causa quasi certa è una variabile " +
        "esportata nella shell: va spostata nel campo \"env\" di claude_desktop_config.json."
    );
  }
}

// await al livello più esterno del modulo: possibile solo in ESM, da cui
// l'obbligo di "type": "module" nel package.json.
await server.connect(transport);
