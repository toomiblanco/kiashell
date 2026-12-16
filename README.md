# 🐚 KiaShell

Una **terminal amable** para personas que no programan, que funciona encima de las IAs que ya existen:
**Claude Code**, **Codex** (OpenAI) y **Gemini** vía **Antigravity** (`agy`, Google).

La persona escribe con sus palabras ("ordená las fotos por año", "resumime este PDF") y KiaShell:

- le pasa el pedido a la IA elegida con instrucciones para hablar simple, sin jerga;
- **pide permiso antes de cambiar algo**, con una tarjeta que dice qué cambia, el riesgo y si se puede deshacer;
- deja **deshacer** los cambios de archivos (con Claude Code);
- **enseña a automatizar**: si nota que algo se repite (lo dice la persona, es algo periódico o aparece en su historial de pedidos), le sugiere una **skill**, una **tarea programada (cron)** o un **hook**, le explica qué es con una analogía y, si dice que sí, lo arma con el mecanismo propio de esa IA.

## Instalar

**Windows** (en PowerShell):
```powershell
irm https://raw.githubusercontent.com/toomiblanco/kiashell/main/install.ps1 | iex
```
**macOS / Linux**:
```bash
curl -fsSL https://raw.githubusercontent.com/toomiblanco/kiashell/main/install.sh | bash
```
El instalador pone Node.js si falta, instala KiaShell y avisa si no hay ninguna IA instalada.

Si ya tenés Node.js 20+: `npm install -g kiashell`

Después, en cualquier terminal: **`kiashell`**. Necesita al menos una IA instalada y con la sesión iniciada: Claude Code (`npm install -g @anthropic-ai/claude-code`), Codex (`npm install -g @openai/codex`) o Antigravity (`agy`, https://antigravity.google).

| Comando | Qué hace |
|---|---|
| `/ideas` | ejemplos por categoría (se eligen con el número) |
| `/ia` | cambiar de IA |
| `/carpeta` | cambiar la carpeta de trabajo |
| `/historial`, `/deshacer` | ver y revertir cambios de archivos |
| `/gusto` | tus preferencias de estilo (ej. `/gusto sin emojis, colores tierra`), que la IA respeta siempre |
| `/aprender` | modo que explica cada concepto mientras trabaja |
| `/actualizar` | instala la última versión. Si al abrir hay una nueva, KiaShell pide actualizar antes de seguir y se reabre solo |
| `/nueva`, `/salir` | charla nueva / cerrar |

Cuando hay opciones (la tarjeta de permiso, elegir IA o carpeta, o preguntas de la IA con opciones), se eligen con las flechas ↑ ↓ y Enter, o con el número. Mientras la IA trabaja, KiaShell muestra qué está haciendo y no toma lo que se escriba.

## Cómo controla cada IA

| IA | Control | Deshacer |
|---|---|---|
| **Claude Code** | Permiso **en cada acción**: KiaShell es el que responde los permisos (`--permission-prompt-tool` → `src/approval-mcp.ts`). | ✔ Antes de cada escritura aprobada guarda una copia. |
| **Codex** | **Plan primero**: investiga en modo solo lectura y propone un plan; si se aprueba, lo hace con escritura limitada a la carpeta (`--sandbox workspace-write`). | ✖ |
| **Gemini (Antigravity)** | Conectado por **ACP** (`agy acp`). **Plan primero** (modo `plan`, solo se permiten comandos de lectura); al aprobar, **cada comando pide permiso** con la tarjeta. Las ediciones dentro de la carpeta las hace directo. | ✖ |

## Por dentro

- `src/cli.ts`: la terminal (tarjetas, comandos, Ctrl+C para frenar).
- `src/coach.ts`: las instrucciones para la IA (estilo, seguridad y cuándo sugerir skills/crones/hooks), más el historial de pedidos.
- `src/providers/`: `claude.ts` (stream-json y permisos), `plan-first.ts` (plan → aprobar → hacer), `codex.ts` y `antigravity.ts` (cliente ACP).
- `src/approval-mcp.ts`: mini servidor MCP que reenvía cada pedido de permiso de Claude Code a KiaShell.
- `src/workspace.ts`: copias de respaldo, papelera e historial para deshacer.
- Datos del usuario en `~/.kiashell/` (`config.json`, `pedidos.jsonl`).

## Desarrollo

- `npm install` y después `npm start`: corre desde el código fuente (Node ejecuta los `.ts` directo).
- `npm run check`: chequea los tipos. `npm run build`: compila a `dist/` (es lo que se publica).
- `npm link`: deja el comando `kiashell` apuntando a esta carpeta (hay que hacer `npm run build` antes).

## Publicar una versión

1. Subir la versión en `package.json` (`npm version patch`, `minor` o `major`).
2. `npm publish` (la primera vez, `npm login`). `prepublishOnly` chequea los tipos y compila solo.
3. Los instaladores se sirven desde la rama `main` del repo: alcanza con hacer push.

## Límites conocidos (v0.4)

- Los comandos que ejecuta la IA (mover con PowerShell, etc.) no se pueden deshacer: por eso la tarjeta lo dice y marca el riesgo.
- Con Antigravity las ediciones de archivos dentro de la carpeta no pasan por la tarjeta: dependen de la configuración de permisos de `agy` (los comandos sí).
- Las sugerencias de automatización dependen del criterio de la IA; KiaShell todavía no crea skills ni crones por su cuenta.
