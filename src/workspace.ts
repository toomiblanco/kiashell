// La carpeta de trabajo: rutas seguras, papelera propia y un historial que permite deshacer.
import fs from "node:fs";
import path from "node:path";

/** Una operación sobre archivos que se puede revertir. */
export type Op =
  | { type: "move"; from: string; to: string }
  | { type: "created"; path: string }
  | { type: "overwrote"; path: string; backup: string };

export interface JournalEntry {
  id: string;
  at: string;
  description: string;
  ops: Op[];
  undone?: boolean;
}

export const INTERNAL_DIR = ".kiashell";

export class Workspace {
  readonly root: string;
  private readonly internal: string;
  private readonly journalFile: string;

  constructor(root: string) {
    this.root = fs.realpathSync(path.resolve(root));
    this.internal = path.join(this.root, INTERNAL_DIR);
    this.journalFile = path.join(this.internal, "historial.json");
    fs.mkdirSync(this.internal, { recursive: true });
  }

  /**
   * Convierte una ruta que eligió la IA en una ruta absoluta dentro de la carpeta de trabajo.
   * Rechaza cualquier cosa que se salga (`..`, rutas absolutas a otro lado, atajos/symlinks).
   */
  resolve(userPath: string): string {
    const target = path.resolve(this.root, userPath || ".");
    this.assertInside(target);
    // Si ya existe, verificamos también la ruta real (por si hay un acceso directo/symlink).
    let probe = target;
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    this.assertInside(fs.realpathSync(probe));
    if (isInside(this.internal, target)) {
      throw new Error("Esa carpeta es interna de KiaShell (papelera e historial); no se puede tocar directamente.");
    }
    return target;
  }

  /** Ruta para mostrarle al usuario y a la IA, relativa a la carpeta de trabajo. */
  rel(abs: string): string {
    const r = path.relative(this.root, abs);
    return r === "" ? "." : r.split(path.sep).join("/");
  }

  private assertInside(abs: string): void {
    if (!isInside(this.root, abs)) {
      throw new Error(`"${abs}" está fuera de la carpeta de trabajo (${this.root}).`);
    }
  }

  // ---------- Operaciones que se registran en el historial ----------

  /** Mueve/renombra sin pisar nada: si el destino existe, falla. */
  move(from: string, to: string, ops: Op[]): void {
    if (!fs.existsSync(from)) throw new Error(`No existe: ${this.rel(from)}`);
    if (fs.existsSync(to)) throw new Error(`Ya existe algo en ${this.rel(to)}; no lo piso.`);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
    ops.push({ type: "move", from, to });
  }

  /** "Borrar" = mover a la papelera de KiaShell. Nunca se borra de verdad. */
  trash(abs: string, ops: Op[], batchId: string): string {
    const dest = path.join(this.internal, "papelera", batchId, path.relative(this.root, abs));
    this.move(abs, dest, ops);
    return dest;
  }

  writeFile(abs: string, contents: string, ops: Op[], batchId: string): "nuevo" | "reemplazado" {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (fs.existsSync(abs)) {
      if (fs.statSync(abs).isDirectory()) throw new Error(`${this.rel(abs)} es una carpeta, no un archivo.`);
      const backup = path.join(this.internal, "copias", batchId, path.relative(this.root, abs));
      fs.mkdirSync(path.dirname(backup), { recursive: true });
      fs.copyFileSync(abs, backup);
      fs.writeFileSync(abs, contents, "utf8");
      ops.push({ type: "overwrote", path: abs, backup });
      return "reemplazado";
    }
    fs.writeFileSync(abs, contents, "utf8");
    ops.push({ type: "created", path: abs });
    return "nuevo";
  }

  /** ¿Esta ruta absoluta está dentro de la carpeta de trabajo? */
  contains(abs: string): boolean {
    return isInside(this.root, path.resolve(abs)) && !isInside(this.internal, path.resolve(abs));
  }

  /**
   * Antes de que otra herramienta (Claude Code) escriba un archivo, guardamos cómo estaba
   * para poder deshacer: copia si existía, o marca de "nuevo" si no.
   */
  backupBeforeWrite(abs: string, batchId: string): Op {
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const backup = path.join(this.internal, "copias", batchId, path.relative(this.root, abs));
      fs.mkdirSync(path.dirname(backup), { recursive: true });
      fs.copyFileSync(abs, backup);
      return { type: "overwrote", path: abs, backup };
    }
    return { type: "created", path: abs };
  }

  mkdir(abs: string, ops: Op[]): boolean {
    if (fs.existsSync(abs)) return false;
    // Registramos la carpeta más alta que no existía, para que deshacer la saque entera.
    let top = abs;
    while (!fs.existsSync(path.dirname(top))) top = path.dirname(top);
    fs.mkdirSync(abs, { recursive: true });
    ops.push({ type: "created", path: top });
    return true;
  }

  // ---------- Historial ----------

  readJournal(): JournalEntry[] {
    try {
      return JSON.parse(fs.readFileSync(this.journalFile, "utf8"));
    } catch {
      return [];
    }
  }

  record(description: string, ops: Op[], id: string): void {
    if (ops.length === 0) return;
    const journal = this.readJournal();
    journal.push({ id, at: new Date().toISOString(), description, ops });
    fs.writeFileSync(this.journalFile, JSON.stringify(journal.slice(-200), null, 2));
  }

  /** Deshace una entrada del historial (por defecto, la última que no se deshizo). */
  undo(id?: string): JournalEntry {
    const journal = this.readJournal();
    const entry = id
      ? journal.find((e) => e.id === id && !e.undone)
      : [...journal].reverse().find((e) => !e.undone);
    if (!entry) throw new Error("No hay nada para deshacer.");

    const problems: string[] = [];
    const undoBatch = `deshacer-${Date.now()}`;
    for (const op of [...entry.ops].reverse()) {
      try {
        if (op.type === "move") {
          if (fs.existsSync(op.from)) throw new Error(`ya hay algo en ${this.rel(op.from)}`);
          fs.mkdirSync(path.dirname(op.from), { recursive: true });
          fs.renameSync(op.to, op.from);
          this.removeEmptyParents(path.dirname(op.to));
        } else if (op.type === "created") {
          // Lo que se creó va a la papelera (por si el usuario lo había editado después).
          if (fs.existsSync(op.path)) this.trash(op.path, [], undoBatch);
        } else if (op.type === "overwrote") {
          fs.copyFileSync(op.backup, op.path);
        }
      } catch (err) {
        problems.push((err as Error).message);
      }
    }
    entry.undone = true;
    fs.writeFileSync(this.journalFile, JSON.stringify(journal, null, 2));
    if (problems.length) {
      throw new Error(`Deshice lo que pude, pero hubo problemas: ${problems.join("; ")}`);
    }
    return entry;
  }

  /** Borra carpetas que quedaron vacías al deshacer (solo vacías, y nunca la carpeta de trabajo). */
  private removeEmptyParents(dir: string): void {
    while (dir !== this.root && isInside(this.root, dir) && fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
      fs.rmdirSync(dir);
      dir = path.dirname(dir);
    }
  }
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
