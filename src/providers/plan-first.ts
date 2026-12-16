// Para IAs que en modo automático no pueden frenar en cada acción (Codex, Gemini):
// primero investigan sin poder cambiar nada y proponen un plan; si la persona dice que sí, lo ejecutan.
import { EXECUTE_MESSAGE, kiashellInstructions, PLAN_MARKER, PLAN_PHASE_RULES } from "../coach.ts";
import type { ProviderId } from "../config.ts";
import { cleanStderr, type Provider, type Running, type TurnContext } from "./types.ts";

export type Phase = "plan" | "hacer";

export abstract class PlanFirstProvider implements Provider {
  abstract readonly id: ProviderId;
  abstract readonly label: string;
  abstract readonly controlNote: string;
  /** Qué se le dice a la persona sobre cómo se ejecuta el plan con esta IA. */
  protected abstract readonly executeWarning: string;

  protected started = false;
  protected running?: Running;
  protected ctx?: TurnContext;
  private stopped = false;
  /** Texto de la respuesta, para detectar la marca de plan. */
  protected reply = "";
  private pendingLine = "";

  /** Corre un paso. Devuelve si terminó bien. */
  protected abstract runPhase(prompt: string, phase: Phase): Promise<{ code: number | null; stderr: string }>;

  reset(): void {
    this.started = false;
  }

  stop(): void {
    this.stopped = true;
    this.running?.kill();
  }

  async send(text: string, ctx: TurnContext): Promise<void> {
    this.ctx = ctx;
    this.stopped = false;
    let message = text;
    // Plan → (aprobación) → hacer. Si la persona responde con un comentario, se vuelve a planear.
    for (let round = 0; round < 5 && !this.stopped; round++) {
      const prompt = this.started
        ? `${PLAN_PHASE_RULES}\n\n## Mensaje de la persona\n${message}`
        : `${kiashellInstructions({ provider: this.id, workspace: ctx.ws.root, learnMode: ctx.learnMode, taste: ctx.taste })}\n\n${PLAN_PHASE_RULES}\n\n## Pedido de la persona\n${message}`;
      if (!(await this.phase(prompt, "plan"))) return;
      if (!this.reply.includes(PLAN_MARKER) || this.stopped) return;

      const answer = await ctx.ui.approve(
        {
          title: "¿Hago lo que te propuse?",
          why: "Es el plan de arriba.",
          risk: "medio",
          undoable: false,
          items: [this.executeWarning],
        },
        false,
      );
      if (answer.approved) {
        await this.phase(EXECUTE_MESSAGE(answer.comment), "hacer");
        return;
      }
      if (!answer.comment) {
        ctx.ui.notice("Listo, no hice nada. Contame qué preferís.");
        return;
      }
      message = `No aprobé el plan. ${answer.comment}`;
    }
  }

  private async phase(prompt: string, phase: Phase): Promise<boolean> {
    this.reply = "";
    this.pendingLine = "";
    const { code, stderr } = await this.runPhase(prompt, phase);
    this.flush(true);
    this.started = true;
    if (this.stopped) return false;
    if (code !== 0) {
      const detail = cleanStderr(stderr);
      this.ctx!.ui.error(`${this.label} terminó con un error.${detail ? `\n${detail}` : ""}\n¿Está instalado y con la sesión iniciada? Probá escribir su nombre en una terminal.`);
      return false;
    }
    return true;
  }

  /** Texto de la IA, en pedazos; se muestra por líneas y sin la marca interna. */
  protected text(chunk: string): void {
    this.reply += chunk;
    this.pendingLine += chunk;
    this.flush(false);
  }

  private flush(all: boolean): void {
    const cut = all ? this.pendingLine.length : this.pendingLine.lastIndexOf("\n") + 1;
    if (cut <= 0) return;
    const out = this.pendingLine.slice(0, cut).split(PLAN_MARKER).join("");
    this.pendingLine = this.pendingLine.slice(cut);
    if (out.trim()) this.ctx!.ui.say(out);
  }
}
