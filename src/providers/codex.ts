// Codex CLI: plan en modo solo lectura; al aprobar, ejecuta con escritura limitada a la carpeta (sandbox).
import { PlanFirstProvider, type Phase } from "./plan-first.ts";
import { runCli, tryParse } from "./types.ts";

export class CodexProvider extends PlanFirstProvider {
  readonly id = "codex" as const;
  readonly label = "Codex";
  readonly controlNote = "Primero te muestro un plan sin tocar nada; si me decís que sí, lo hago, y solo puedo escribir dentro de tu carpeta.";
  protected readonly executeWarning =
    "Codex va a hacer todos los pasos seguidos, sin frenar en cada uno. Solo puede escribir dentro de tu carpeta de trabajo, pero estos cambios no se pueden deshacer con /deshacer.";

  private threadId?: string;

  override reset(): void {
    super.reset();
    this.threadId = undefined;
  }

  protected runPhase(prompt: string, phase: Phase) {
    const ws = this.ctx!.ws;
    const sandbox = phase === "plan" ? "read-only" : "workspace-write";
    const common = ["--json", "--skip-git-repo-check"];
    const args = this.threadId
      ? ["exec", "resume", this.threadId, ...common, "-c", `sandbox_mode=${sandbox}`, "-"]
      : ["exec", ...common, "--sandbox", sandbox, "-C", ws.root, "-"];
    this.running = runCli("codex", args, { cwd: ws.root, stdin: prompt, onLine: (l) => this.onEvent(tryParse(l)) });
    return this.running.done;
  }

  private onEvent(ev: any): void {
    const ui = this.ctx!.ui;
    if (!ev) return;
    if (ev.type === "thread.started" && ev.thread_id) this.threadId = ev.thread_id;
    const item = ev.item;
    if (ev.type === "item.started" && item?.type === "command_execution") {
      ui.activity(`Ejecutando: ${String(item.command ?? "").slice(0, 120)}`);
    } else if (ev.type === "item.completed" && item) {
      switch (item.type) {
        case "agent_message": this.text((item.text ?? "") + "\n"); break;
        case "reasoning": if (item.text) ui.thinking(item.text); break;
        case "command_execution":
          ui.activityDone(item.exit_code === 0 || item.status === "completed", `Comando ${item.exit_code === 0 ? "terminado" : `con error (${item.exit_code ?? item.status})`}`);
          break;
        case "file_change":
          for (const ch of item.changes ?? []) ui.activityDone(true, `${ch.kind === "add" ? "Creé" : ch.kind === "delete" ? "Saqué" : "Modifiqué"} ${ch.path}`);
          break;
        case "web_search": ui.activityDone(true, `Busqué en internet: ${item.query ?? ""}`); break;
        case "error": ui.error(item.message ?? "Error de Codex"); break;
      }
    } else if (ev.type === "turn.failed" || ev.type === "error") {
      ui.error(ev.error?.message ?? ev.message ?? "Codex tuvo un error.");
    }
  }
}
