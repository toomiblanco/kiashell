// Claude Code: cada acción que cambia algo pasa por la tarjeta "¿Te parece bien?" de KiaShell,
// gracias a --permission-prompt-tool (un mini servidor MCP propio que le pregunta a la persona).
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { kiashellInstructions } from "../coach.ts";
import { cleanStderr, runCli, tryParse, type ApprovalCard, type Provider, type Running, type TurnContext } from "./types.ts";

// .ts al correr desde el código fuente, .js en el paquete compilado.
const HERE = fileURLToPath(import.meta.url);
const MCP_SCRIPT = path.join(path.dirname(HERE), "..", "approval-mcp" + path.extname(HERE));
const READ_ONLY = new Set(["Read", "Glob", "Grep", "LS", "TodoWrite", "WebSearch", "WebFetch", "NotebookRead", "ToolSearch"]);

export class ClaudeProvider implements Provider {
  readonly id = "claude" as const;
  readonly label = "Claude Code";
  readonly controlNote = "Te pido permiso antes de cada cambio, y los cambios en archivos se pueden deshacer.";

  private sessionId?: string;
  private running?: Running;
  private readonly autoApproved = new Set<string>();
  private ctx?: TurnContext;
  private counter = 0;

  reset(): void {
    this.sessionId = undefined;
    this.autoApproved.clear();
  }

  stop(): void {
    this.running?.kill();
  }

  async send(text: string, ctx: TurnContext): Promise<void> {
    this.ctx = ctx;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kiashell-"));
    const bridge = await this.startBridge();
    try {
      const promptFile = path.join(tmp, "instrucciones.md");
      fs.writeFileSync(promptFile, kiashellInstructions("claude", ctx.ws.root, ctx.learnMode));
      const mcpFile = path.join(tmp, "mcp.json");
      fs.writeFileSync(mcpFile, JSON.stringify({
        mcpServers: {
          kiashell: {
            command: process.execPath,
            args: [MCP_SCRIPT],
            env: { KIASHELL_APPROVAL_URL: bridge.url, KIASHELL_APPROVAL_TOKEN: bridge.token },
          },
        },
      }));

      const args = [
        "-p",
        "--output-format", "stream-json",
        "--verbose",
        "--append-system-prompt-file", promptFile,
        "--mcp-config", mcpFile,
        "--permission-prompt-tool", "mcp__kiashell__aprobar",
      ];
      if (this.sessionId) args.push("--resume", this.sessionId);

      const labels = new Map<string, string>();
      this.running = runCli("claude", args, {
        cwd: ctx.ws.root,
        stdin: text,
        // La persona puede tardar en contestar una tarjeta: que Claude Code la espere.
        env: { MCP_TOOL_TIMEOUT: String(24 * 3600 * 1000) },
        onLine: (line) => this.onEvent(tryParse(line), labels),
      });
      const { code, stderr } = await this.running.done;
      if (code !== 0 && code !== null && !this.sawResult) {
        ctx.ui.error(`Claude Code terminó con un error.${cleanStderr(stderr) ? `\n${cleanStderr(stderr)}` : ""}\n¿Está instalado y con la sesión iniciada? Probá abrir una terminal y escribir: claude`);
      }
    } finally {
      this.sawResult = false;
      bridge.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  private sawResult = false;

  private onEvent(ev: any, labels: Map<string, string>): void {
    const ui = this.ctx!.ui;
    if (!ev) return;
    if (ev.session_id) this.sessionId = ev.session_id;
    if (ev.type === "assistant") {
      for (const block of ev.message?.content ?? []) {
        if (block.type === "thinking" && block.thinking) ui.thinking(block.thinking);
        else if (block.type === "text" && block.text?.trim()) ui.say(block.text);
        else if (block.type === "tool_use") {
          const label = activityLabel(block.name, block.input ?? {}, this.ctx!.ws.root);
          if (label) {
            labels.set(block.id, label);
            ui.activity(label);
          }
        }
      }
    } else if (ev.type === "user") {
      for (const block of ev.message?.content ?? []) {
        if (block.type !== "tool_result" || !labels.has(block.tool_use_id)) continue;
        const label = labels.get(block.tool_use_id)!;
        labels.delete(block.tool_use_id);
        ui.activityDone(!block.is_error, block.is_error ? `${label} (no se hizo)` : label);
      }
    } else if (ev.type === "result") {
      this.sawResult = true;
      if (ev.is_error && ev.subtype !== "success") ui.error(`Claude Code no pudo terminar: ${ev.result ?? ev.subtype}`);
    }
  }

  // ---------------------------------------------------------------- permisos

  /** Servidor local donde el mini MCP pregunta "¿puedo hacer esto?". */
  private startBridge(): Promise<{ url: string; token: string; close: () => void }> {
    const token = randomBytes(16).toString("hex");
    const server = http.createServer(async (req, res) => {
      if (req.method !== "POST" || req.headers["x-kiashell-token"] !== token) {
        res.writeHead(403).end();
        return;
      }
      let body = "";
      for await (const chunk of req) body += chunk;
      let decision: object;
      try {
        decision = await this.decide(JSON.parse(body));
      } catch (err) {
        decision = { behavior: "deny", message: `KiaShell tuvo un problema: ${(err as Error).message}` };
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(decision));
    });
    return new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address() as { port: number };
        resolve({ url: `http://127.0.0.1:${port}/aprobar`, token, close: () => server.close() });
      });
    });
  }

  private async decide({ tool_name, input }: { tool_name: string; input: Record<string, any> }): Promise<object> {
    const { ws, ui } = this.ctx!;
    const allow = () => ({ behavior: "allow", updatedInput: input });
    if (READ_ONLY.has(tool_name)) return allow();

    const card = buildCard(tool_name, input, ws.root, (p) => ws.contains(p));
    const canRemember = card.risk === "bajo" && card.undoable;
    let answer = { approved: true } as { approved: boolean; comment?: string; rememberLowRisk?: boolean };
    if (!(canRemember && this.autoApproved.has(tool_name))) {
      answer = await ui.approve(card, canRemember);
      if (answer.rememberLowRisk && canRemember) this.autoApproved.add(tool_name);
    }
    if (!answer.approved) {
      return {
        behavior: "deny",
        message: `La persona NO aprobó esta acción.${answer.comment ? ` Dijo: "${answer.comment}"` : ""} No la repitas igual; preguntale qué prefiere o proponé otra cosa.`,
      };
    }
    // Guardamos cómo estaba el archivo para poder deshacer.
    const file = fileOf(tool_name, input);
    if (file && ws.contains(file)) {
      const batch = `${Date.now()}-${++this.counter}`;
      ws.record(card.title, [ws.backupBeforeWrite(path.resolve(ws.root, file), batch)], batch);
    }
    return allow();
  }
}

// ---------------------------------------------------------------- traducción a lenguaje simple

function fileOf(tool: string, input: Record<string, any>): string | undefined {
  if (["Write", "Edit", "MultiEdit"].includes(tool)) return input.file_path;
  if (tool === "NotebookEdit") return input.notebook_path;
  return undefined;
}

function short(p: string, root: string): string {
  const rel = path.relative(root, path.resolve(root, p));
  return !rel.startsWith("..") && !path.isAbsolute(rel) ? rel.split(path.sep).join("/") : p;
}

function activityLabel(tool: string, input: Record<string, any>, root: string): string | undefined {
  switch (tool) {
    case "Read": return `Leyendo ${short(input.file_path ?? "", root)}`;
    case "Glob": case "Grep": case "LS": return "Buscando archivos";
    case "Bash": case "PowerShell": return input.description || "Ejecutando un comando";
    case "Write": return `Guardando ${short(input.file_path ?? "", root)}`;
    case "Edit": case "MultiEdit": return `Modificando ${short(input.file_path ?? "", root)}`;
    case "WebSearch": return `Buscando en internet: ${input.query ?? ""}`;
    case "WebFetch": return "Leyendo una página web";
    case "Task": case "Agent": return "Delegando una parte del trabajo";
    case "Skill": return `Usando la skill ${input.skill ?? input.name ?? ""}`;
    case "TodoWrite": return undefined;
    default: return tool.startsWith("mcp__") ? `Usando ${tool.split("__")[1]}` : `Usando ${tool}`;
  }
}

const DANGER = /\b(rm|rmdir|del|erase|Remove-Item|rd|format|diskpart|reg\s+(add|delete)|Set-ExecutionPolicy|shutdown|Stop-Computer|curl|wget|Invoke-WebRequest|iwr|npm\s+i|pip\s+install|choco|winget|sudo)\b/i;
const CHANGES = /\b(mv|move|Move-Item|ren|rename|Rename-Item|cp|copy|Copy-Item|mkdir|md|New-Item|Set-Content|Out-File|Add-Content|>|schtasks|crontab)\b/i;

export function buildCard(tool: string, input: Record<string, any>, root: string, inside: (p: string) => boolean): ApprovalCard {
  const file = fileOf(tool, input);
  if (file) {
    const abs = path.resolve(root, file);
    const outside = !inside(abs);
    const exists = fs.existsSync(abs);
    const isAutomation = /[\\/]\.(claude|codex|gemini)[\\/]/.test(abs);
    const card: ApprovalCard = {
      title: tool === "Write" ? (exists ? `Reemplazar el archivo ${short(file, root)}` : `Crear el archivo ${short(file, root)}`) : `Modificar el archivo ${short(file, root)}`,
      why: isAutomation ? "Es parte de una automatización (skill, hook o configuración de la IA)." : "Es parte del plan que te expliqué.",
      risk: outside ? "alto" : exists ? "medio" : "bajo",
      undoable: !outside,
      items: [
        outside ? `⚠️ Está FUERA de tu carpeta de trabajo: ${abs}` : exists ? "Guardo una copia del original para poder deshacer." : "Es un archivo nuevo.",
      ],
    };
    if (tool === "Write") card.technical = String(input.content ?? "").slice(0, 4000);
    else if (tool === "Edit") card.technical = `Antes:\n${String(input.old_string ?? "").slice(0, 1500)}\n\nDespués:\n${String(input.new_string ?? "").slice(0, 1500)}`;
    else card.technical = JSON.stringify(input, null, 2).slice(0, 4000);
    return card;
  }
  if (tool === "Bash" || tool === "PowerShell") {
    const cmd = String(input.command ?? "");
    const risk = DANGER.test(cmd) ? "alto" : CHANGES.test(cmd) ? "medio" : "bajo";
    return {
      title: "Ejecutar un comando en la computadora",
      why: input.description || "Es parte del plan que te expliqué.",
      risk,
      undoable: false,
      items: [risk === "alto" ? "⚠️ Este comando puede borrar cosas, instalar programas o conectarse a internet." : risk === "medio" ? "Este comando cambia archivos o carpetas." : "Este comando solo consulta o crea cosas nuevas."],
      technical: cmd,
    };
  }
  return {
    title: `Usar la herramienta ${tool.replace(/^mcp__/, "").replace(/__/g, " › ")}`,
    why: "Claude Code necesita permiso para esto.",
    risk: "medio",
    undoable: false,
    items: [],
    technical: JSON.stringify(input, null, 2).slice(0, 4000),
  };
}
