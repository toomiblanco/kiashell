#!/usr/bin/env bash
# Instalador de KiaShell para macOS y Linux.
# Uso:  curl -fsSL https://raw.githubusercontent.com/toomiblanco/kiashell/main/install.sh | bash
set -euo pipefail

say() { printf '  %s\n' "$1"; }

echo
say "🐚 Instalando KiaShell..."
echo

if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  if command -v brew >/dev/null 2>&1; then
    say "Instalando Node.js con Homebrew..."
    brew install node
  else
    say "Necesito Node.js 20 o más nuevo. Descargalo de https://nodejs.org (versión LTS) y volvé a correr este instalador."
    exit 1
  fi
fi

say "Instalando KiaShell..."
npm install -g kiashell

echo
say "✔ KiaShell quedó instalado."
found=""
for c in claude codex agy; do command -v "$c" >/dev/null 2>&1 && found="$found $c"; done
if [ -z "$found" ]; then
  say "Todavía no tenés ninguna IA instalada. KiaShell funciona encima de alguna de estas:"
  say "  • Claude Code: npm install -g @anthropic-ai/claude-code"
  say "  • Codex (OpenAI): npm install -g @openai/codex"
  say "  • Gemini (Antigravity): https://antigravity.google"
else
  say "IAs encontradas:$found"
fi
echo
say "Para usarlo, abrí una terminal nueva y escribí:  kiashell"
echo
