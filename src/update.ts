// Aviso de versión nueva, como hacen las CLIs: una consulta a npm por día, sin demorar el arranque.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { KIASHELL_HOME } from "./config.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_JSON = path.join(HERE, "..", "package.json");
const CACHE_FILE = path.join(KIASHELL_HOME, "actualizacion.json");
const LATEST_URL = "https://registry.npmjs.org/kiashell/latest";
const ONE_DAY = 24 * 60 * 60 * 1000;

export function currentVersion(): string {
  try {
    return JSON.parse(fs.readFileSync(PACKAGE_JSON, "utf8")).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** Instalado con npm (adentro de node_modules) o corriendo desde el código fuente. */
export function installedFromNpm(): boolean {
  return HERE.split(path.sep).includes("node_modules");
}

/** true si a es más nueva que b (versiones x.y.z; lo que no es número se ignora). */
export function isNewer(a: string, b: string): boolean {
  const parse = (v: string) => v.split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  }
  return false;
}

interface Cache {
  checkedAt: number;
  latest?: string;
}

function readCache(): Cache {
  try {
    return JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
  } catch {
    return { checkedAt: 0 };
  }
}

async function fetchLatest(timeoutMs: number): Promise<string | undefined> {
  try {
    const res = await fetch(LATEST_URL, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { version?: unknown };
    return typeof data.version === "string" ? data.version : undefined;
  } catch {
    return undefined; // Sin internet o npm lento: no pasa nada.
  }
}

/**
 * Devuelve la versión nueva disponible, si hay. Usa lo que se averiguó la última vez y,
 * si pasó más de un día, vuelve a preguntarle a npm (esperando como mucho un segundo y medio).
 */
export async function checkForUpdate(): Promise<string | undefined> {
  if (process.env.KIASHELL_NO_UPDATE_CHECK || process.env.CI) return undefined;
  const cache = readCache();
  let latest = cache.latest;
  if (Date.now() - cache.checkedAt > ONE_DAY) {
    const fresh = await fetchLatest(1500);
    if (fresh) {
      latest = fresh;
      try {
        fs.mkdirSync(KIASHELL_HOME, { recursive: true });
        fs.writeFileSync(CACHE_FILE, JSON.stringify({ checkedAt: Date.now(), latest } satisfies Cache));
      } catch {
        // Si no se puede guardar, se vuelve a consultar la próxima vez.
      }
    }
  }
  return latest && isNewer(latest, currentVersion()) ? latest : undefined;
}

/** Corre la actualización con npm, mostrando lo que hace. Devuelve true si salió bien. */
export function runUpdate(): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("npm install -g kiashell@latest", { shell: true, stdio: "inherit" });
    child.on("error", () => resolve(false));
    child.on("close", (code) => {
      if (code === 0) {
        try {
          fs.rmSync(CACHE_FILE, { force: true });
        } catch {
          // Da igual.
        }
      }
      resolve(code === 0);
    });
  });
}
