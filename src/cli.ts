// KiaShell: una terminal amable encima de Claude Code, Codex y Gemini.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { Writable } from "node:stream";
import { spawn } from "node:child_process";
import { OPTIONS_END, OPTIONS_START } from "./coach.ts";
import { loadConfig, logRequest, saveConfig, suggestedFolders, type Config, type ProviderId } from "./config.ts";
import { ClaudeProvider } from "./providers/claude.ts";
import { CodexProvider } from "./providers/codex.ts";
import { AntigravityProvider } from "./providers/antigravity.ts";
import { isInstalled, type ApprovalAnswer, type ApprovalCard, type Provider, type UI } from "./providers/types.ts";
import { checkForUpdate, currentVersion, installedFromNpm, runUpdate } from "./update.ts";
import { Workspace } from "./workspace.ts";

// ---------------------------------------------------------------- colores

const tty = process.stdout.isTTY;
const c = (code: string) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = c("1"), dim = c("2"), italic = c("3");
const orange = c("38;5;173"), green = c("32"), yellow = c("33"), red = c("31"), cyan = c("36");

/** Si la última línea impresa es una actividad en curso ("⋯ …"), se puede reescribir. */
let activityOnLastLine = false;
const out = (s = ""): void => { clearSpinner(); activityOnLastLine = false; process.stdout.write(s); };
const line = (s = ""): void => out(s + "\n");

/** Markdown mínimo para la terminal. */
function md(s: string): string {
  return s
    .replace(/^#{1,4}\s+(.*)$/gm, (_, t) => bold(orange(t)))
    .replace(/\*\*([^*]+)\*\*/g, (_, t) => bold(t))
    .replace(/`([^`]+)`/g, (_, t) => cyan(t))
    .replace(/^(\s*)[-*]\s+/gm, "$1• ");
}

// ---------------------------------------------------------------- IAs

const PROVIDERS: { id: ProviderId; label: string; command: string; install: string }[] = [
  { id: "claude", label: "Claude Code", command: "claude", install: "npm install -g @anthropic-ai/claude-code" },
  { id: "codex", label: "Codex (OpenAI)", command: "codex", install: "npm install -g @openai/codex" },
  { id: "gemini", label: "Gemini (Antigravity)", command: "agy", install: "instalá Antigravity desde https://antigravity.google" },
];

function makeProvider(id: ProviderId): Provider {
  if (id === "codex") return new CodexProvider();
  if (id === "gemini") return new AntigravityProvider();
  return new ClaudeProvider();
}

// ---------------------------------------------------------------- ideas

const IDEAS: [string, string[]][] = [
  ["🗂️  Archivos y carpetas", [
    "Ordená las fotos de esta carpeta en subcarpetas por año y mes. Antes mostrame cómo quedaría.",
    "Mostrame qué archivos y carpetas ocupan más espacio y sugerime qué podría sacar.",
    "Buscá archivos que parezcan duplicados y decime cuáles podría sacar del medio.",
  ]],
  ["📄 Documentos y planillas", [
    "Buscá el PDF de esta carpeta y haceme un resumen con los puntos clave.",
    "Tengo una planilla CSV desprolija: revisala y proponeme cómo limpiarla.",
    "Juntá las planillas con el mismo formato en una sola.",
  ]],
  ["🛠️  Crear cosas", [
    "Quiero una página web simple para mi emprendimiento. Preguntame lo necesario y después creala.",
    "Creame una lista de tareas que pueda abrir en el navegador y que recuerde lo que anoto.",
  ]],
  ["🎨 Con tu estilo", [
    "Quiero un logo y una paleta de colores para mi emprendimiento. Antes preguntame qué estilo me gusta.",
    "Revisá este texto y sacale todo lo que suene genérico o a escrito por una IA.",
  ]],
  ["⚙️  Automatizar", [
    "Todas las semanas ordeno a mano la carpeta Descargas. ¿Se puede automatizar?",
    "¿Qué es una skill, un hook y una tarea programada? Explicámelo con ejemplos de mi día a día.",
  ]],
  ["🎓 Aprender", [
    "Explicame qué hay en esta carpeta y para qué sirve cada tipo de archivo.",
    "¿Qué tipo de cosas podés hacer por mí en esta computadora?",
  ]],
];
const IDEA_LIST = IDEAS.flatMap(([, items]) => items);

// ---------------------------------------------------------------- estado

let config: Config = loadConfig();
let ws: Workspace;
let provider: Provider;
let working = false;

/** Mientras la IA trabaja (y no hay una pregunta abierta), lo que se teclea no se muestra ni cuenta. */
const busy = (): boolean => tty && working && !waiting && !selecting;
/** Hay un menú con flechas abierto: las teclas son para el menú, no para escribir. */
let selecting = false;

// readline escribe en este "espejo" de la pantalla, que se calla mientras KiaShell está ocupado.
const rlOutput = new Writable({
  write(chunk, _enc, cb) {
    if (!busy() && !selecting) process.stdout.write(chunk);
    cb();
  },
});
Object.defineProperty(rlOutput, "columns", { get: () => process.stdout.columns });
Object.defineProperty(rlOutput, "rows", { get: () => process.stdout.rows });
(rlOutput as unknown as { isTTY: boolean }).isTTY = tty;
process.stdout.on("resize", () => rlOutput.emit("resize"));

const rl = readline.createInterface({ input: process.stdin, output: rlOutput, terminal: tty, prompt: "" });
let currentAsk: AbortController | undefined;
// Sin terminal (texto pegado o pruebas), las líneas se encolan para no perder nada.
// En la terminal, lo escrito mientras trabajo se descarta: nunca puede contestar una tarjeta de permiso sin verla.
const queued: string[] = [];
let waiting: ((line: string) => void) | undefined;
rl.on("line", (l) => {
  if (selecting) return;
  if (waiting) waiting(l);
  else if (busy()) spinner.hint();
  else queued.push(l);
});
if (tty) process.stdin.on("keypress", (_s, key: { ctrl?: boolean; name?: string } | undefined) => {
  if (busy() && !(key?.ctrl && key.name === "c")) spinner.hint();
});

// ---------------------------------------------------------------- menú con flechas

interface ChoiceItem {
  label: string;
  hint?: string;
  /** Al elegirla, se pide texto libre. */
  write?: boolean;
}
type Choice = { index: number; text?: string } | undefined;

/**
 * Muestra opciones para elegir con ↑ ↓ y Enter (o con el número). Sin terminal, numeradas.
 * Devuelve undefined si se cancela (Esc o Ctrl+C).
 */
async function choose(items: ChoiceItem[], initial = 0): Promise<Choice> {
  if (!tty) {
    items.forEach((it, i) => line(`   ${cyan(String(i + 1))}. ${it.label}${it.hint ? dim(`  ${it.hint}`) : ""}`));
    const a = (await ask(orange("  › "))).trim();
    if (!a) return undefined;
    const i = Number(a) - 1;
    if (Number.isInteger(i) && items[i]) {
      if (items[i].write) {
        const text = (await ask(orange("  ✎ "))).trim();
        return text ? { index: i, text } : undefined;
      }
      return { index: i };
    }
    if (/^\d+$/.test(a)) {
      line(red("  Esa opción no existe."));
      return undefined;
    }
    return { index: -1, text: a };
  }

  let sel = Math.max(0, Math.min(initial, items.length - 1));
  const footer = dim("   ↑ ↓ para moverte · Enter para elegir · Esc para cancelar");
  const render = (first: boolean) => {
    if (!first) process.stdout.write(`\x1b[${items.length + 1}A`);
    items.forEach((it, i) => {
      const num = dim(`${i + 1}.`);
      const text = i === sel ? `${orange("❯")} ${num} ${bold(it.label)}` : `  ${num} ${it.label}`;
      process.stdout.write(`\x1b[2K   ${text}${it.hint ? dim(`  ${it.hint}`) : ""}\n`);
    });
    process.stdout.write(`\x1b[2K${footer}\n`);
  };

  clearSpinner();
  selecting = true;
  process.stdout.write("\x1b[?25l"); // esconder el cursor
  render(true);
  const picked = await new Promise<number>((resolve) => {
    const ac = new AbortController();
    currentAsk = ac;
    const finish = (i: number) => {
      process.stdin.off("keypress", onKey);
      currentAsk = undefined;
      resolve(i);
    };
    ac.signal.addEventListener("abort", () => finish(-1));
    const onKey = (str: string | undefined, key: { name?: string; ctrl?: boolean } | undefined) => {
      const name = key?.name;
      if (name === "up" || name === "k") sel = (sel - 1 + items.length) % items.length;
      else if (name === "down" || name === "j" || name === "tab") sel = (sel + 1) % items.length;
      else if (name === "return" || name === "enter") return finish(sel);
      else if (name === "escape") return finish(-1);
      else if (str && /^[1-9]$/.test(str) && Number(str) <= items.length) {
        sel = Number(str) - 1;
        render(false);
        return finish(sel);
      } else return;
      render(false);
    };
    process.stdin.on("keypress", onKey);
  });
  // Lo que readline haya juntado (números, Enter) no cuenta como texto.
  rl.write(null, { ctrl: true, name: "e" });
  rl.write(null, { ctrl: true, name: "u" });
  selecting = false;
  process.stdout.write("\x1b[?25h");
  // El menú se achica a una línea con lo elegido.
  process.stdout.write(`\x1b[${items.length + 1}A\x1b[0J`);
  if (picked < 0) {
    line(dim("   (cancelado)"));
    return undefined;
  }
  line(`   ${orange("›")} ${items[picked].label}`);
  if (items[picked].write) {
    const text = (await ask(orange("   ✎ "))).trim();
    return text ? { index: picked, text } : undefined;
  }
  return { index: picked };
}

// ---------------------------------------------------------------- indicador de trabajo

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
let spinnerShown = false;

function clearSpinner(): void {
  if (spinnerShown) process.stdout.write("\r\x1b[2K");
  spinnerShown = false;
}

const spinner = {
  timer: undefined as NodeJS.Timeout | undefined,
  startedAt: 0,
  frame: 0,
  label: "Pensando",
  hintUntil: 0,
  start() {
    if (!tty) return;
    this.startedAt = Date.now();
    this.label = "Pensando";
    this.timer = setInterval(() => this.draw(), 100);
  },
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    clearSpinner();
  },
  /** Alguien tecleó mientras trabajo: le explico por qué no aparece. */
  hint() {
    this.hintUntil = Date.now() + 4000;
    this.draw();
  },
  draw() {
    if (!this.timer || !busy()) return;
    const secs = Math.round((Date.now() - this.startedAt) / 1000);
    const time = secs >= 60 ? `${Math.floor(secs / 60)} min ${secs % 60} s` : `${secs} s`;
    const tail = Date.now() < this.hintUntil
      ? yellow("✋ Todavía estoy trabajando: esperá a que termine, o apretá Ctrl+C para frenarme.")
      : dim(`${time} · Ctrl+C para frenar`);
    const text = `${orange(FRAMES[this.frame++ % FRAMES.length])} ${this.label}… ${tail}`;
    process.stdout.write("\r\x1b[2K" + text);
    spinnerShown = true;
  },
};
/** Al reabrir KiaShell después de actualizar, cerrar la entrada no tiene que terminar el programa. */
let relaunching = false;
rl.on("close", () => { if (!working && !relaunching) process.exit(0); });

/** Pregunta algo; si se frena con Ctrl+C mientras espera, devuelve "". */
function ask(q: string): Promise<string> {
  if (queued.length) {
    const l = queued.shift()!;
    if (!tty) line(q + l);
    return Promise.resolve(l);
  }
  if (tty && rl.line) {
    // Borra lo que se haya tecleado mientras trabajaba (no se vio), para empezar limpio.
    rl.write(null, { ctrl: true, name: "e" });
    rl.write(null, { ctrl: true, name: "u" });
  }
  out(q);
  return new Promise((resolve) => {
    const ac = new AbortController();
    currentAsk = ac;
    const done = (l: string) => { waiting = undefined; currentAsk = undefined; resolve(l); };
    waiting = done;
    ac.signal.addEventListener("abort", () => done(""));
  });
}

// ---------------------------------------------------------------- pantalla

/** Opciones que la IA propuso en su última respuesta (bloque OPTIONS_START…OPTIONS_END). */
let aiOptions: string[] = [];
let capturingOptions = false;

const ui: UI = {
  thinking(text) {
    spinner.label = "Pensando";
    line(dim(italic(`💭 ${text.replace(/\s+/g, " ").trim().slice(0, 400)}`)));
  },
  say(text) {
    // Las opciones que marca la IA no se imprimen: se guardan para mostrarlas como menú al final.
    const shown: string[] = [];
    for (const l of text.split("\n")) {
      const t = l.trim();
      if (t === OPTIONS_START) { capturingOptions = true; aiOptions = []; continue; }
      if (t === OPTIONS_END) { capturingOptions = false; continue; }
      if (capturingOptions) {
        const opt = t.replace(/^([-*•]|\d+[.)])\s*/, "").trim();
        if (opt) aiOptions.push(opt);
        continue;
      }
      shown.push(l);
    }
    const visible = shown.join("\n");
    if (visible.trim()) out(md(visible.endsWith("\n") ? visible : visible + "\n"));
  },
  activity(text) {
    spinner.label = text;
    line(dim(`   ⋯ ${text}…`));
    activityOnLastLine = tty;
  },
  activityDone(ok, text) {
    // Si nada se imprimió en el medio, reemplazamos "⋯ haciendo…" por el resultado.
    spinner.label = "Pensando";
    clearSpinner();
    if (activityOnLastLine) process.stdout.write("\x1b[1A\x1b[2K");
    line(ok ? green(`   ✔ ${text}`) : red(`   ✖ ${text}`));
  },
  notice(text) {
    line(dim(`\n   ${text}`));
  },
  error(text) {
    line(red(`\n😕 ${text}`));
  },
  approve: askApproval,
};

async function askApproval(card: ApprovalCard, allowRemember: boolean): Promise<ApprovalAnswer> {
  const color = card.risk === "alto" ? red : card.risk === "medio" ? yellow : green;
  const bar = color("│");
  // Un comando corto se muestra; el contenido de archivos y lo largo, solo si la persona lo pide.
  const techLines = card.technical?.split("\n") ?? [];
  const showTechInline = techLines.length === 1 && techLines[0].length <= 90 && !card.noChanges;
  const undoText = card.noChanges ? green("✔ no cambia nada") : card.undoable ? "↩️  se puede deshacer" : red("⛔ no se puede deshacer");
  line();
  line(color("┌─ ¿Te parece bien? ") + dim("─".repeat(30)));
  line(`${bar} ${bold(card.title)}`);
  line(`${bar} ${card.why}`);
  line(`${bar} ${color(`Riesgo ${card.risk}`)} · ${undoText}`);
  for (const item of card.items) line(`${bar}   ${item}`);
  if (showTechInline) for (const l of techLines) line(`${bar}   ${cyan(l)}`);
  line(color("└") + dim("─".repeat(48)));
  const canDetail = techLines.length > 0 && !showTechInline;
  if (tty) return approvalMenu(card, allowRemember, canDetail ? techLines : []);
  const options = () => line(`[${bold("s")}]í  [${bold("n")}]o  ${allowRemember ? `[${bold("t")}]odo lo simple sin preguntar  ` : ""}${canDetail ? `[${bold("d")}]etalle técnico  ` : ""}${dim("(o escribí qué preferís)")}`);
  options();

  while (true) {
    const raw = (await ask(orange("› "))).trim();
    const a = raw.toLowerCase();
    if (canDetail && ["d", "detalle"].includes(a)) {
      for (const l of techLines.slice(0, 60)) line(`   ${cyan(l)}`);
      if (techLines.length > 60) line(dim(`   … (${techLines.length - 60} líneas más)`));
      options();
      continue;
    }
    if (["s", "si", "sí", "dale", "ok", "y", "yes"].includes(a)) return { approved: true };
    if (allowRemember && ["t", "todo"].includes(a)) {
      line(dim("   Hecho: en esta charla no te pregunto más por cambios simples de este tipo."));
      return { approved: true, rememberLowRisk: true };
    }
    if (["n", "no", ""].includes(a)) return { approved: false };
    // Otra cosa = "no, pero..." con comentario, para que la IA ajuste el plan.
    return { approved: false, comment: raw };
  }
}

/** La tarjeta de permiso con flechas. */
async function approvalMenu(card: ApprovalCard, allowRemember: boolean, techLines: string[]): Promise<ApprovalAnswer> {
  type Action = "yes" | "no" | "all" | "detail" | "comment";
  const items: (ChoiceItem & { action: Action })[] = [
    { label: card.noChanges ? "Sí" : "Sí, hacelo", action: "yes" },
    { label: "No", action: "no" },
  ];
  if (allowRemember) items.push({ label: "Sí, y no me preguntes más por cambios simples", hint: "(en esta charla)", action: "all" });
  if (techLines.length) items.push({ label: "Ver el detalle técnico", action: "detail" });
  items.push({ label: "Escribir otra cosa…", hint: "(por ejemplo, qué preferís que haga)", write: true, action: "comment" });
  // Con riesgo alto arranca marcado en "No": un Enter apurado no aprueba nada peligroso.
  const initial = card.risk === "alto" ? 1 : 0;

  while (true) {
    const choice = await choose(items, initial);
    const action = choice ? items[choice.index]?.action : "no";
    if (action === "detail") {
      for (const l of techLines.slice(0, 60)) line(`   ${cyan(l)}`);
      if (techLines.length > 60) line(dim(`   … (${techLines.length - 60} líneas más)`));
      line();
      continue;
    }
    if (action === "yes") return { approved: true };
    if (action === "all") {
      line(dim("   Hecho: en esta charla no te pregunto más por cambios simples de este tipo."));
      return { approved: true, rememberLowRisk: true };
    }
    if (action === "comment" && choice?.text) return { approved: false, comment: choice.text };
    return { approved: false };
  }
}

let stoppedByUser = false;

async function sendToAI(text: string): Promise<void> {
  working = true;
  stoppedByUser = false;
  aiOptions = [];
  capturingOptions = false;
  line();
  spinner.start();
  try {
    // Si cambió algo entre mensajes (por ejemplo, el gusto), se lo contamos a la IA junto con el pedido.
    const message = pendingNotes.length ? `[Aviso de KiaShell: ${pendingNotes.splice(0).join(" ")}]\n\n${text}` : text;
    await provider.send(message, { ws, learnMode: config.learnMode, taste: config.taste, ui });
  } catch (err) {
    ui.error((err as Error).message);
  } finally {
    spinner.stop();
    working = false;
    capturingOptions = false;
  }
  line();
}

// ---------------------------------------------------------------- comandos

function start(): void {
  ws = new Workspace(config.workspace);
  provider = makeProvider(config.provider!);
}

function header(): void {
  line();
  line(`  ${bold(orange("🐚 KiaShell"))}  ${dim("— tu compu, en tus palabras")}`);
  line(`  ${dim("IA:")} ${provider.label}   ${dim("Carpeta:")} ${ws.root}   ${dim("Modo aprender:")} ${config.learnMode ? green("sí") : "no"}`);
  line(`  ${dim(provider.controlNote)}`);
  line();
  line(`  Contame qué necesitás. Escribí ${cyan("/ideas")} para ver ejemplos o ${cyan("/ayuda")} para ver los comandos.`);
  line();
}

function help(): void {
  line();
  const cmds: [string, string][] = [
    ["/ideas", "ejemplos de cosas que puedo hacer (elegí uno con su número)"],
    ["/ia", "elegir qué IA usar: Claude Code, Codex o Gemini"],
    ["/carpeta", "cambiar la carpeta donde trabajo"],
    ["/historial", "los cambios de archivos que se pueden deshacer"],
    ["/deshacer", "deshace el último cambio de archivos"],
    ["/gusto", "tus preferencias de estilo (ej: /gusto sin emojis, colores tierra)"],
    ["/aprender", "prender o apagar el modo aprender"],
    ["/actualizar", "instalar la última versión de KiaShell"],
    ["/nueva", "empezar una charla nueva"],
    ["/salir", "cerrar KiaShell"],
  ];
  for (const [cmd, desc] of cmds) line(`  ${cyan(cmd.padEnd(12))} ${desc}`);
  line(dim("\n  Mientras trabajo, Ctrl+C me frena. Sin nada en curso, Ctrl+C cierra KiaShell."));
  line();
}

function ideas(): void {
  line();
  let n = 1;
  for (const [group, items] of IDEAS) {
    line(`  ${bold(group)}`);
    for (const item of items) line(`   ${cyan(String(n++).padStart(2))}. ${item}`);
    line();
  }
  line(dim("  Escribí el número para usar una idea, o escribí la tuya.\n"));
}

function history(): void {
  const entries = ws.readJournal().filter((e) => !e.undone).slice(-15).reverse();
  line();
  if (!entries.length) return line(dim("  Todavía no hay cambios para deshacer en esta carpeta.\n"));
  for (const e of entries) {
    const when = new Date(e.at).toLocaleString("es-AR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    line(`  ${dim(when)}  ${e.description}`);
  }
  line(dim("\n  /deshacer revierte el último.\n"));
}

/** Elige la IA. Devuelve false si no hay ninguna instalada. */
async function chooseProvider(force: boolean): Promise<boolean> {
  const status = PROVIDERS.map((p) => ({ ...p, ok: isInstalled(p.command) }));
  const available = status.filter((p) => p.ok);
  if (!available.length) {
    line(red("\n  No encontré ninguna IA instalada."));
    line("  KiaShell funciona encima de alguna de estas. Instalá una (necesitás Node.js) y volvé a abrir KiaShell:\n");
    for (const p of status) line(`   • ${bold(p.label)}: ${cyan(p.install)}`);
    line();
    return false;
  }
  if (!force && config.provider && available.some((p) => p.id === config.provider)) return true;
  if (!force && available.length === 1) {
    config.provider = available[0].id;
    saveConfig(config);
    return true;
  }
  line(`\n  ${bold("¿Con qué IA querés trabajar?")}`);
  line(dim("   Claude Code te pide permiso en cada paso; Codex y Gemini primero te muestran un plan.\n"));
  const current = status.findIndex((p) => p.id === config.provider);
  const choice = await choose(
    status.map((p) => ({
      label: p.label,
      hint: (p.ok ? "✔ instalada" : `no instalada: ${p.install}`) + (p.id === config.provider ? "  ← actual" : ""),
    })),
    current >= 0 ? current : Math.max(0, status.findIndex((p) => p.ok)),
  );
  const picked = choice ? status[choice.index] : undefined;
  if (!picked) return Boolean(config.provider);
  if (!picked.ok) {
    line(red(`  ${picked.label} no está instalada. Se instala con: ${picked.install}`));
    return Boolean(config.provider);
  }
  config.provider = picked.id;
  saveConfig(config);
  return true;
}

async function chooseFolder(): Promise<void> {
  const options = suggestedFolders();
  line(`\n  ${bold("¿En qué carpeta trabajo?")} ${dim(`(ahora: ${ws.root})`)}\n`);
  const choice = await choose([
    ...options.map((f) => ({ label: f.label, hint: f.path })),
    { label: "Otra carpeta…", hint: "(pegá la ruta)", write: true },
  ]);
  if (!choice) return;
  const typed = choice.text?.trim().replace(/^"|"$/g, "");
  const picked = typed ? path.resolve(typed) : options[choice.index]?.path;
  if (!picked) return line(red("  Esa opción no existe."));
  fs.mkdirSync(picked, { recursive: true });
  config.workspace = picked;
  saveConfig(config);
  config = loadConfig();
  start();
  line(green(`  ✔ Ahora trabajo en ${ws.root} (charla nueva).\n`));
}

/**
 * Hay una versión nueva: para seguir hay que actualizar (o salir). Si la actualización falla,
 * se sigue con la versión actual, para que nadie quede sin poder usar KiaShell.
 */
async function requireUpdate(latest: string): Promise<void> {
  line(yellow(`  ✨ Hay una versión nueva de KiaShell: ${latest} (tenés la ${currentVersion()}).`));
  if (!tty) {
    line(`     Escribí ${cyan("/actualizar")} para instalarla.\n`);
    return;
  }
  line("     Para seguir, primero hay que actualizar. Tarda unos segundos.\n");
  const choice = await choose([
    { label: "Actualizar ahora", hint: "(después se vuelve a abrir solo)" },
    { label: "Salir" },
  ]);
  if (!choice || choice.index === 1) {
    line(dim("\n  Cuando quieras actualizar, volvé a abrir KiaShell. ¡Hasta luego! 👋"));
    process.exit(0);
  }
  line(`\n  Instalando la versión ${latest}…\n`);
  working = true; // lo que se teclee mientras instala no cuenta
  const ok = await runUpdate(() => line(yellow("\n  No salió en el primer intento (a veces npm tarda unos minutos en tener la versión nueva). Pruebo de nuevo en 15 segundos…\n")));
  working = false;
  if (ok) {
    line(green(`\n  ✔ Listo, ya tenés la ${latest}. Abriendo KiaShell de nuevo…\n`));
    await relaunch();
  }
  line(red("\n  No se pudo actualizar. Por ahora seguís con la versión de antes."));
  line(dim("  Probá de nuevo con /actualizar, o en otra terminal:  npm install -g kiashell@latest\n"));
}

/** Reabre KiaShell (ya actualizado) en esta misma ventana y termina cuando la nueva termina. */
function relaunch(): Promise<never> {
  relaunching = true;
  rl.close();
  process.stdin.pause();
  const child = spawn(process.execPath, [process.argv[1], ...process.argv.slice(2)], { stdio: "inherit" });
  child.on("exit", (code) => process.exit(code ?? 0));
  child.on("error", () => {
    line(red("  No pude volver a abrirlo solo: escribí  kiashell  para seguir."));
    process.exit(0);
  });
  // Esperamos a la nueva versión; este proceso ya no hace nada más.
  return new Promise<never>(() => {});
}

/** /actualizar: instala la última versión. Devuelve true si hay que cerrar KiaShell. */
async function updateCommand(): Promise<boolean> {
  line();
  if (!installedFromNpm()) {
    line("  Estás usando KiaShell desde el código fuente: para actualizarlo, bajá los cambios con git (git pull).\n");
    return false;
  }
  line(`  Tenés la versión ${currentVersion()}. Busco e instalo la última…\n`);
  working = true; // lo que se teclee mientras instala no cuenta
  const ok = await runUpdate(() => line(yellow("\n  No salió en el primer intento (a veces npm tarda unos minutos en tener la versión nueva). Pruebo de nuevo en 15 segundos…\n")));
  working = false;
  if (ok) {
    line(green("\n  ✔ Listo. Abriendo KiaShell de nuevo con la versión nueva…\n"));
    await relaunch();
  }
  line(red("\n  No se pudo actualizar."));
  line("  Probá de nuevo en unos minutos con /actualizar, o en otra terminal:  npm install -g kiashell@latest");
  line(dim("  Si dice que no tiene permiso, en Mac o Linux probá con sudo adelante.\n"));
  return false;
}

/** Avisos para la IA que viajan con el próximo mensaje. */
const pendingNotes: string[] = [];

/** /gusto: ver, agregar, quitar o borrar preferencias de estilo. */
function tasteCommand(arg: string): void {
  line();
  const lower = arg.toLowerCase();
  if (!arg) {
    if (!config.taste.length) {
      line("  Todavía no guardaste preferencias de gusto.");
    } else {
      line(`  ${bold("Tu gusto")} ${dim("(se aplica en todo lo que hago)")}:`);
      config.taste.forEach((t, i) => line(`   ${cyan(String(i + 1))}. ${t}`));
    }
    line(dim("\n  Agregar:  /gusto sin emojis, colores tierra, tono formal"));
    line(dim("  Quitar:   /gusto quitar 2        Borrar todo:  /gusto borrar\n"));
    return;
  }
  const remove = lower.match(/^(quitar|sacar)\s+(\d+)$/);
  if (remove) {
    const [removed] = config.taste.splice(Number(remove[2]) - 1, 1);
    if (!removed) return line(red("  Ese número no está en la lista.\n"));
    saveConfig(config);
    pendingNotes.push(`la persona ya no quiere esta preferencia de gusto: "${removed}".`);
    return line(green(`  ✔ Saqué: ${removed}\n`));
  }
  if (lower === "borrar") {
    config.taste = [];
    saveConfig(config);
    pendingNotes.push("la persona borró todas sus preferencias de gusto.");
    return line(green("  ✔ Borré todas tus preferencias de gusto.\n"));
  }
  config.taste.push(arg);
  saveConfig(config);
  pendingNotes.push(`la persona guardó una nueva preferencia de gusto, respetala de ahora en más: "${arg}".`);
  line(green(`  ✔ Guardado. De ahora en más tengo en cuenta: ${arg}\n`));
}

// ---------------------------------------------------------------- loop principal

async function handle(input: string): Promise<boolean> {
  const cmd = input.toLowerCase();
  if (cmd === "/actualizar") return !(await updateCommand());
  if (cmd === "/gusto" || cmd.startsWith("/gusto ")) {
    tasteCommand(input.slice(6).trim());
    return true;
  }
  if (["/salir", "/exit", "/quit", "salir"].includes(cmd)) return false;
  if (cmd === "/ayuda" || cmd === "/help" || cmd === "?") help();
  else if (cmd === "/ideas") ideas();
  else if (cmd === "/historial") history();
  else if (cmd === "/carpeta") await chooseFolder();
  else if (cmd === "/ia") {
    const before = config.provider;
    await chooseProvider(true);
    if (config.provider !== before) {
      start();
      line(green(`  ✔ Ahora uso ${provider.label} (charla nueva). ${provider.controlNote}\n`));
    }
  } else if (cmd === "/nueva") { provider.reset(); line(green("  ✔ Charla nueva.\n")); }
  else if (cmd === "/aprender") {
    config.learnMode = !config.learnMode;
    saveConfig(config);
    provider.reset();
    line(`  Modo aprender ${config.learnMode ? green("activado") : "desactivado"} (empieza una charla nueva).\n`);
  } else if (cmd === "/deshacer") {
    try { line(green(`  ↩️  Deshecho: ${ws.undo().description}\n`)); }
    catch (err) { line(red(`  ${(err as Error).message}\n`)); }
  } else if (cmd.startsWith("/")) {
    line(red(`  No conozco ese comando. Probá /ayuda.\n`));
  } else {
    const text = /^\d+$/.test(input) && IDEA_LIST[Number(input) - 1] ? IDEA_LIST[Number(input) - 1] : input;
    if (text !== input) line(dim(`  → ${text}`));
    logRequest({ at: new Date().toISOString(), provider: provider.id, workspace: ws.root, text });
    let next: string | undefined = text;
    while (next) {
      await sendToAI(next);
      next = undefined;
      // Si la IA terminó con opciones, se eligen con las flechas y la elección va como respuesta.
      const options = aiOptions.splice(0);
      if (options.length >= 2 && !stoppedByUser) {
        const choice = await choose([...options.map((label) => ({ label })), { label: "Escribir otra cosa…", write: true }]);
        if (choice) next = choice.text ?? options[choice.index];
        if (next) logRequest({ at: new Date().toISOString(), provider: provider.id, workspace: ws.root, text: next });
      }
    }
  }
  return true;
}

rl.on("SIGINT", () => {
  if (working) {
    currentAsk?.abort();
    stoppedByUser = true;
    provider.stop();
    line(yellow("\n   ■ Frenado. Podés seguir cuando quieras."));
  } else {
    line(dim("\n  ¡Hasta luego! 👋"));
    process.exit(0);
  }
});

async function main(): Promise<void> {
  // Se consulta en paralelo, mientras la persona elige la IA; nunca frena el arranque más de 1,5 s.
  const update = installedFromNpm() ? checkForUpdate() : Promise.resolve(undefined);
  if (!(await chooseProvider(false))) process.exit(1);
  start();
  header();
  const latest = await update;
  if (latest) await requireUpdate(latest);
  while (true) {
    const input = (await ask(bold(orange("vos › ")))).trim();
    if (!input) continue;
    if (!(await handle(input))) break;
  }
  line(dim("  ¡Hasta luego! 👋"));
  rl.close();
}

main();
