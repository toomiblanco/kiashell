// Mini servidor MCP que Claude Code usa para pedir permiso (--permission-prompt-tool).
// Cada pedido se reenvía a KiaShell, que le muestra la tarjeta a la persona y devuelve la respuesta.
// Habla JSON-RPC por stdin/stdout, un mensaje por línea.
import readline from "node:readline";

const URL_ = process.env.KIASHELL_APPROVAL_URL!;
const TOKEN = process.env.KIASHELL_APPROVAL_TOKEN!;

const reply = (id: unknown, result: unknown) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
const replyError = (id: unknown, message: string) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message } }) + "\n");

const TOOL = {
  name: "aprobar",
  description: "Pide permiso a la persona (a través de KiaShell) antes de usar una herramienta.",
  inputSchema: {
    type: "object",
    properties: {
      tool_name: { type: "string" },
      input: { type: "object" },
      tool_use_id: { type: "string" },
    },
    required: ["tool_name", "input"],
  },
};

async function ask(args: { tool_name: string; input: Record<string, unknown> }): Promise<string> {
  try {
    const res = await fetch(URL_, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-KiaShell-Token": TOKEN },
      body: JSON.stringify(args),
    });
    const decision = await res.json();
    return JSON.stringify(decision);
  } catch {
    return JSON.stringify({ behavior: "deny", message: "KiaShell no respondió; por seguridad no se hizo nada." });
  }
}

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  let msg: any;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (id === undefined) return; // notificaciones
  switch (method) {
    case "initialize":
      return reply(id, {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "kiashell", version: "0.2.0" },
      });
    case "ping":
      return reply(id, {});
    case "tools/list":
      return reply(id, { tools: [TOOL] });
    case "tools/call": {
      if (params?.name !== TOOL.name) return replyError(id, "Herramienta desconocida");
      const text = await ask(params.arguments ?? {});
      return reply(id, { content: [{ type: "text", text }] });
    }
    default:
      return replyError(id, `Método no soportado: ${method}`);
  }
});
