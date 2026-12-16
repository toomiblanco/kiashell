// Configuración y memoria de KiaShell, guardadas en ~/.kiashell (solo en esta compu).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ProviderId = "claude" | "codex" | "gemini";

export interface Config {
  /** Qué IA usar (tiene que estar instalada). */
  provider?: ProviderId;
  /** Carpeta en la que trabaja la IA. */
  workspace: string;
  /** Si está activo, KiaShell explica los conceptos mientras trabaja. */
  learnMode: boolean;
  /** Preferencias de gusto de la persona ("minimalista", "sin emojis"…), se aplican siempre. */
  taste: string[];
}

/** Dónde guarda KiaShell sus datos. KIASHELL_HOME permite usar otra carpeta (por ejemplo, para pruebas). */
export const KIASHELL_HOME = process.env.KIASHELL_HOME || path.join(os.homedir(), ".kiashell");
const CONFIG_FILE = path.join(KIASHELL_HOME, "config.json");
const REQUESTS_FILE = path.join(KIASHELL_HOME, "pedidos.jsonl");

export function defaultWorkspace(): string {
  return process.env.KIASHELL_HOME ? path.join(KIASHELL_HOME, "carpeta") : path.join(os.homedir(), "KiaShell");
}

export function loadConfig(): Config {
  let saved: Partial<Config> = {};
  try {
    saved = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  } catch {
    // Primera vez.
  }
  const config: Config = {
    provider: saved.provider,
    workspace: saved.workspace || defaultWorkspace(),
    learnMode: saved.learnMode ?? true,
    taste: Array.isArray(saved.taste) ? saved.taste.filter((t) => typeof t === "string" && t.trim()) : [],
  };
  fs.mkdirSync(config.workspace, { recursive: true });
  return config;
}

export function saveConfig(config: Config): void {
  fs.mkdirSync(KIASHELL_HOME, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

/** Carpetas comunes para ofrecer como atajo. */
export function suggestedFolders(): { label: string; path: string }[] {
  const home = os.homedir();
  return [
    { label: "KiaShell (carpeta de práctica)", path: defaultWorkspace() },
    { label: "Escritorio", path: path.join(home, "Desktop") },
    { label: "Documentos", path: path.join(home, "Documents") },
    { label: "Descargas", path: path.join(home, "Downloads") },
    { label: "Imágenes", path: path.join(home, "Pictures") },
  ].filter((c) => c.path === defaultWorkspace() || fs.existsSync(c.path));
}

// ---------------------------------------------------------------- pedidos

export interface RequestLog {
  at: string;
  provider: string;
  workspace: string;
  text: string;
}

/** Guardamos cada pedido para que la IA pueda notar tareas que se repiten. */
export function logRequest(entry: RequestLog): void {
  fs.mkdirSync(KIASHELL_HOME, { recursive: true });
  fs.appendFileSync(REQUESTS_FILE, JSON.stringify({ ...entry, text: entry.text.slice(0, 500) }) + "\n");
}

export function recentRequests(limit = 25): RequestLog[] {
  try {
    return fs.readFileSync(REQUESTS_FILE, "utf8").trim().split("\n").filter(Boolean)
      .slice(-limit).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
