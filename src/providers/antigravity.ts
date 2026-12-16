// Gemini vía Antigravity (`agy`), conectado por el Agent Client Protocol (ACP, `agy acp`).
// Plan primero (modo "plan"); al aprobar pasa a modo "default", donde cada comando
// le pide permiso a la persona con la tarjeta de KiaShell (session/request_permission).
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import readline from "node:readline";
import { buildCard } from "./claude.ts";
import { PlanFirstProvider, type Phase } from "./plan-first.ts";
import type { ApprovalCard } from "./types.ts";

type Json = any;

export class AntigravityProvider extends PlanFirstProvider {
  readonly id = "gemini" as const;
  readonly label = "Gemini (Antigravity)";
  readonly controlNote = "Primero te muestro un plan sin tocar nada; si me decís que sí, lo hago y te pido permiso antes de cada comando.";
  protected readonly executeWarning =
    "Antigravity va a hacer los pasos del plan. Los cambios de archivos dentro de tu carpeta los hace directo; antes de cada comando te pregunto. Estos cambios no se pueden deshacer con /deshacer.";

  private proc?: ChildProcess;
  private sessionId?: string;
  private nextId = 0;
  private pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  private phaseNow: Phase = "plan";
  private stderr = "";
  private readonly toolLabels = new Map<string, string>();

  override reset(): void {
    super.reset();
    this.shutdown();
  }

  override stop(): void {
    super.stop();
    if (this.sessionId) this.notify("session/cancel", { sessionId: this.sessionId });
  }

  protected async runPhase(prompt: string, phase: Phase): Promise<{ code: number | null; stderr: string }> {
    this.phaseNow = phase;
    try {
      await this.ensureSession();
      await this.request("session/set_mode", { sessionId: this.sessionId, modeId: phase === "plan" ? "plan" : "default" });
      const res = await this.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text: prompt }] });
      if (res?.stopReason === "refusal") this.ctx!.ui.error("Antigravity prefirió no hacer ese pedido.");
      return { code: 0, stderr: "" };
    } catch (err) {
      return { code: 1, stderr: `${(err as Error).message}\n${this.stderr}` };
    }
  }

  // ---------------------------------------------------------------- conexión ACP

  private async ensureSession(): Promise<void> {
    if (this.proc && this.sessionId) return;
    const cwd = this.ctx!.ws.root;
    this.stderr = "";
    // `agy` puede ser un .cmd/.exe en el PATH; sin argumentos variables, así que la shell es segura.
    const proc = spawn("agy acp", { cwd, shell: true, windowsHide: true });
    this.proc = proc;
    proc.stderr?.on("data", (d: Buffer) => { if (this.stderr.length < 10_000) this.stderr += d.toString("utf8"); });
    proc.on("close", () => {
      for (const p of this.pending.values()) p.reject(new Error("Antigravity se cerró."));
      this.pending.clear();
      // Si se cayó, la próxima charla arranca de nuevo (con las instrucciones de KiaShell).
      if (this.proc === proc) { this.proc = undefined; this.sessionId = undefined; this.started = false; }
    });
    readline.createInterface({ input: proc.stdout! }).on("line", (l) => this.onMessage(l));

    await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "kiashell", version: "0.2.0" },
    });
    const session = await this.request("session/new", { cwd, mcpServers: [] });
    this.sessionId = session.sessionId;
  }

  private shutdown(): void {
    const pid = this.proc?.pid;
    this.proc = undefined;
    this.sessionId = undefined;
    if (!pid) return;
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore" });
    else process.kill(pid, "SIGTERM");
  }

  private write(msg: Json): void {
    this.proc?.stdin?.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  }

  private notify(method: string, params: Json): void {
    this.write({ method, params });
  }

  private request(method: string, params: Json): Promise<Json> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ id, method, params });
    });
  }

  private onMessage(line: string): void {
    let m: Json;
    try { m = JSON.parse(line); } catch { return; }
    // Respuesta a algo que pedimos nosotros.
    if (m.id !== undefined && !m.method) {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (m.error) p?.reject(new Error(m.error.message ?? "Error de Antigravity"));
      else p?.resolve(m.result);
      return;
    }
    if (m.method === "session/update") return this.onUpdate(m.params?.update ?? {});
    if (m.method === "session/request_permission") {
      void this.onPermission(m.params).then((result) => this.write({ id: m.id, result }));
      return;
    }
    // Cualquier otro pedido del agente: no lo soportamos.
    if (m.id !== undefined) this.write({ id: m.id, error: { code: -32601, message: "KiaShell no soporta esto" } });
  }

  private onUpdate(u: Json): void {
    const ui = this.ctx!.ui;
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
        if (u.content?.type === "text") this.text(u.content.text);
        break;
      case "agent_thought_chunk":
        if (u.content?.text?.trim()) ui.thinking(u.content.text);
        break;
      case "tool_call": {
        const label = toolLabel(u);
        this.toolLabels.set(u.toolCallId, label);
        ui.activity(label);
        break;
      }
      case "tool_call_update": {
        if (u.status !== "completed" && u.status !== "failed") break;
        const label = this.toolLabels.get(u.toolCallId) ?? toolLabel(u);
        this.toolLabels.delete(u.toolCallId);
        ui.activityDone(u.status === "completed", u.status === "completed" ? label : `${label} (no se hizo)`);
        break;
      }
    }
  }

  private async onPermission(params: Json): Promise<Json> {
    const options: { optionId: string; kind: string }[] = params.options ?? [];
    const pick = (kinds: string[]) => options.find((o) => kinds.includes(o.kind))?.optionId;
    const allow = pick(["allow_once"]) ?? pick(["allow_always"]);
    const deny = pick(["reject_once"]) ?? pick(["reject_always"]);
    // En el paso de plan no se cambia nada: solo se permiten comandos que claramente solo miran.
    if (this.phaseNow === "plan" && allow && isReadOnlyCommand(params.toolCall ?? {})) return { outcome: { outcome: "selected", optionId: allow } };
    if (this.phaseNow === "plan" || !allow) return { outcome: deny ? { outcome: "selected", optionId: deny } : { outcome: "cancelled" } };

    const answer = await this.ctx!.ui.approve(cardFor(params.toolCall ?? {}, this.ctx!.ws.root), false);
    if (answer.approved) return { outcome: { outcome: "selected", optionId: allow } };
    if (answer.comment) this.ctx!.ui.notice(`Le aviso a Antigravity: "${answer.comment}". Escribilo también en tu próximo mensaje si querés que cambie el plan.`);
    return { outcome: deny ? { outcome: "selected", optionId: deny } : { outcome: "cancelled" } };
  }
}

const READ_ONLY_CMDLETS = /^(Get-ChildItem|gci|dir|ls|Get-Content|gc|cat|type|Test-Path|Get-Item|gi|Get-ItemProperty|Get-Location|pwd|Resolve-Path|Measure-Object|measure|Select-Object|select|Sort-Object|sort|Where-Object|where|Group-Object|Format-Table|ft|Format-List|fl|Get-Date|Get-FileHash|Select-String|sls)$/i;

/** Un comando que solo consulta: cmdlets de lectura en una tubería, sin redirecciones ni encadenados. */
function isReadOnlyCommand(t: Json): boolean {
  if (t.kind !== "execute") return false;
  const cmd = String(argsOf(t).CommandLine ?? "").trim();
  if (!cmd || /[;&>`]|\$\(|\b(Remove|Set|New|Move|Copy|Rename|Out|Add|Clear|Invoke|Start|Stop)-/i.test(cmd)) return false;
  return cmd.split("|").every((seg) => READ_ONLY_CMDLETS.test(seg.trim().split(/\s+/)[0] ?? ""));
}

function argsOf(t: Json): Json {
  return t.rawInput ?? t.args ?? {};
}

function toolLabel(t: Json): string {
  const a = argsOf(t);
  if (t.kind === "execute") return a.toolSummary || `Ejecutando: ${String(a.CommandLine ?? t.title ?? "").slice(0, 100)}`;
  if (t.kind === "edit") return `Guardando ${String(a.Path ?? a.TargetFile ?? t.title ?? "").split(/[\\/]/).pop()}`;
  if (t.kind === "read") return `Leyendo ${String(a.AbsolutePath ?? a.Path ?? t.title ?? "").split(/[\\/]/).pop()}`;
  if (t.kind === "search") return "Buscando archivos";
  if (t.kind === "fetch") return "Buscando en internet";
  return t.title || `Usando ${t.name ?? "una herramienta"}`;
}

function cardFor(t: Json, root: string): ApprovalCard {
  const a = argsOf(t);
  if (t.kind === "execute") return buildCard("Bash", { command: a.CommandLine ?? t.title ?? "", description: a.toolSummary }, root, () => true);
  return {
    title: t.title ? `Antigravity quiere: ${t.title}` : `Usar ${t.name ?? "una herramienta"}`,
    why: "Es parte del plan que aprobaste.",
    risk: t.kind === "delete" ? "alto" : "medio",
    undoable: false,
    items: [],
    technical: JSON.stringify(a, null, 2).slice(0, 3000),
  };
}
