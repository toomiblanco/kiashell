# Instalador de KiaShell para Windows.
# Uso (en PowerShell):  irm https://raw.githubusercontent.com/toomiblanco/kiashell/main/install.ps1 | iex
$ErrorActionPreference = "Stop"

function Say($text, $color = "White") { Write-Host "  $text" -ForegroundColor $color }

Write-Host ""
Say "🐚 Instalando KiaShell..." "Yellow"
Write-Host ""

# 1. Node.js (lo que hace funcionar a KiaShell)
$node = Get-Command node -ErrorAction SilentlyContinue
$needsNode = -not $node
if ($node) {
  $major = [int]((node --version).TrimStart("v").Split(".")[0])
  if ($major -lt 20) { $needsNode = $true; Say "Tu Node.js es viejo (v$major). Lo actualizo." }
}
if ($needsNode) {
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Say "Necesito Node.js. Descargalo de https://nodejs.org (versión LTS), instalalo y volvé a correr este instalador." "Red"
    exit 1
  }
  Say "Instalando Node.js (puede pedirte permiso de administrador)..."
  winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
  # Recargar el PATH para usar Node recién instalado en esta misma ventana.
  $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
}

# 2. KiaShell
Say "Instalando KiaShell..."
npm install -g kiashell
if ($LASTEXITCODE -ne 0) { Say "No se pudo instalar KiaShell con npm." "Red"; exit 1 }

# 3. ¿Hay alguna IA?
$ias = @(
  @{ Name = "Claude Code";          Cmd = "claude"; How = "npm install -g @anthropic-ai/claude-code" },
  @{ Name = "Codex (OpenAI)";       Cmd = "codex";  How = "npm install -g @openai/codex" },
  @{ Name = "Gemini (Antigravity)"; Cmd = "agy";    How = "https://antigravity.google" }
)
$found = $ias | Where-Object { Get-Command $_.Cmd -ErrorAction SilentlyContinue }

Write-Host ""
Say "✔ KiaShell quedó instalado." "Green"
if ($found) {
  Say ("IAs encontradas: " + (($found | ForEach-Object { $_.Name }) -join ", ")) "Green"
} else {
  Say "Todavía no tenés ninguna IA instalada. KiaShell funciona encima de alguna de estas:" "Yellow"
  foreach ($ia in $ias) { Say ("  • " + $ia.Name + ": " + $ia.How) }
  Say "Instalá una, iniciá sesión (escribiendo su nombre en una terminal) y listo."
}
Write-Host ""
Say "Para usarlo, abrí una terminal nueva y escribí:  kiashell" "Cyan"
Write-Host ""
