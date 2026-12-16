// Lo común a todas las IAs: qué le pueden pedir a la pantalla y cómo se corre un proceso.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import readline from "node:readline";
import type { ProviderId } from "../config.ts";
import type { Workspace } from "../workspace.ts";

export type Risk = "bajo" | "medio" | "alto";

/** Lo que ve la persona antes de aprobar una acción. */
export interface ApprovalCard {
  title: string;
  why: string;
  risk: Risk;
  items: string[];
  technical?: string;
  undoable: boolean;
  /** La acción no cambia nada (por ejemplo, abrir un archivo). */
  noChanges?: boolean;
}

export interface ApprovalAnswer {
  approved: boolean;
  comment?: string;
  /** "No me preguntes más por cosas así de simples en esta charla". */
  rememberLowRisk?: boolean;
}

/** Lo que los proveedores le piden a la interfaz. */
export interface UI {
  thinking(text: string): void;
  say(text: string): void;
  activity(text: string): void;
  activityDone(ok: boolean, text: string): void;
  notice(text: string): void;
  error(text: string): void;
  approve(card: ApprovalCard, allowRemember: boolean): Promise<ApprovalAnswer>;
}

export interface TurnContext {
  ws: Workspace;
  learnMode: boolean;
  /** Preferencias de gusto guardadas con /gusto. */
  taste: string[];
  ui: UI;
}

export interface Provider {
  readonly id: ProviderId;
  readonly label: string;
  /** Cómo controla los cambios, para explicárselo a la persona. */
  readonly controlNote: string;
  send(text: string, ctx: TurnContext): Promise<void>;
  /** Frena lo que esté haciendo. */
  stop(): void;
  /** Olvida la charla actual. */
  reset(): void;
}

// ---------------------------------------------------------------- procesos

const isWindows = process.platform === "win32";

export function isInstalled(command: string): boolean {
  const r = spawnSync(isWindows ? "where.exe" : "which", [command], { stdio: "ignore" });
  return r.status === 0;
}

/** Comillas para cmd.exe / sh. Los textos largos van por stdin o archivo, no por acá. */
function quote(arg: string): string {
  if (/^[\w\-.:=\/\\]+$/.test(arg)) return arg;
  return isWindows ? `"${arg.replace(/"/g, '""')}"` : `'${arg.replace(/'/g, `'\\''`)}'`;
}

export interface RunOptions {
  cwd: string;
  stdin?: string;
  env?: NodeJS.ProcessEnv;
  /** Cada línea de stdout (los CLIs emiten un JSON por línea). */
  onLine: (line: string) => void;
}

export interface Running {
  child: ChildProcess;
  done: Promise<{ code: number | null; stderr: string }>;
  kill: () => void;
}

/**
 * Corre una CLI de IA. En Windows los CLIs de npm son archivos .cmd, así que hace falta la shell;
 * por eso el texto del pedido va por stdin y no como argumento.
 */
export function runCli(command: string, args: string[], opts: RunOptions): Running {
  const child = spawn([command, ...args].map(quote).join(" "), {
    cwd: opts.cwd,
    shell: true,
    env: { ...process.env, ...opts.env },
    windowsHide: true,
  });
  child.stdin?.end(opts.stdin ?? "");
  let stderr = "";
  child.stderr?.on("data", (d: Buffer) => { if (stderr.length < 20_000) stderr += d.toString("utf8"); });
  const rl = readline.createInterface({ input: child.stdout! });
  rl.on("line", (l) => { if (l.trim()) opts.onLine(l); });
  const done = new Promise<{ code: number | null; stderr: string }>((resolve) => {
    child.on("error", (err) => resolve({ code: -1, stderr: stderr + err.message }));
    child.on("close", (code) => resolve({ code, stderr }));
  });
  const kill = () => {
    if (child.exitCode !== null || !child.pid) return;
    if (isWindows) spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
    else child.kill("SIGTERM");
  };
  return { child, done, kill };
}

export function tryParse(line: string): any {
  try { return JSON.parse(line); } catch { return undefined; }
}

/** Saca líneas de advertencia que no le sirven a la persona. */
export function cleanStderr(stderr: string): string {
  return stderr.split("\n").filter((l) => l.trim() && !/Security Warning|DeprecationWarning|ExperimentalWarning/i.test(l))
    .slice(-8).join("\n");
}
