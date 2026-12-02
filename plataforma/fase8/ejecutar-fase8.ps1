<#
.SYNOPSIS
  Fase 8 en el PC Windows: protege el repositorio, inspecciona el equipo y ejecuta
  la cadena del gemelo virtual VV-1 con un Mosquitto REAL (Docker, proyecto aislado).

.DESCRIPTION
  Fase 0  git status: si hay cambios locales SE DETIENE y muestra opciones (no toca nada).
  Fase 1  inspección: Windows, Node/npm, Docker/Compose, puertos, recursos, Python,
          numpy/scipy/paho-mqtt y compilador de C. Guarda inspeccion-windows.json.
  Fase 2-5 python -m gemelo_virtual.fase8 (pruebas del broker, 3 corridas, latencia
          y corte de 25 s del broker). No toca el broker de la plataforma (1883/1884).

  No ejecuta npm install. No instala nada salvo con -PrepararEntorno (crea
  .tools\venv-gemelo con gemelo_virtual\requirements.txt). No cambia de rama salvo
  con -CambiarRama y con el árbol limpio. No modifica main.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File plataforma\fase8\ejecutar-fase8.ps1
  powershell -ExecutionPolicy Bypass -File plataforma\fase8\ejecutar-fase8.ps1 -CambiarRama -PrepararEntorno
#>
param(
  [switch]$CambiarRama,
  [switch]$PrepararEntorno,
  [switch]$SoloInspeccion,
  [int]$Corridas = 3,
  [string]$Python = ""
)
$ErrorActionPreference = "Stop"
$Rama = "codex/gemelo-virtual-novena"
$Raiz = (git rev-parse --show-toplevel).Trim()
Set-Location $Raiz
$Salida = Join-Path $Raiz "plataforma\fase8\resultados"
New-Item -ItemType Directory -Force -Path $Salida | Out-Null

function Titulo($t) { Write-Host ""; Write-Host "=== $t ===" -ForegroundColor Cyan }

# ── Fase 0: protección del entorno ───────────────────────────────────────────
Titulo "Fase 0 - estado del repositorio"
$actual = (git branch --show-current).Trim()
$cambios = @(git status --porcelain=v1 --untracked-files=all)
Write-Host "Rama actual: $actual"
git log --oneline -3
if ($cambios.Count -gt 0) {
  Write-Host ""
  Write-Host "Hay cambios locales o archivos sin seguimiento ($($cambios.Count)):" -ForegroundColor Yellow
  $cambios | Select-Object -First 40 | ForEach-Object { Write-Host "  $_" }
  Write-Host ""
  Write-Host "Me detengo para no sobrescribir nada. Opciones (elige tú):" -ForegroundColor Yellow
  Write-Host "  1) Guardarlos en una rama propia:  git switch -c respaldo/$(Get-Date -Format yyyyMMdd-HHmm); git add -A; git commit -m 'respaldo'"
  Write-Host "  2) Apartarlos temporalmente:        git stash push -u -m 'antes de fase 8'"
  Write-Host "  3) Clonar el repositorio en otra carpeta y ejecutar allí la fase 8."
  Write-Host "  Archivos ajenos (p. ej. la carpeta arduino-data) NO deben añadirse al repositorio."
  exit 2
}
if ($actual -ne $Rama) {
  if (-not $CambiarRama) {
    Write-Host "La rama del gemelo es $Rama. Vuelve a ejecutar con -CambiarRama (el árbol está limpio)." -ForegroundColor Yellow
    exit 3
  }
  git fetch origin $Rama
  git switch $Rama
}
git pull --ff-only origin $Rama
Write-Host "Commit: $((git rev-parse --short HEAD).Trim())"

# ── Fase 1: inspección ───────────────────────────────────────────────────────
Titulo "Fase 1 - inspección de Windows"
function Version($cmd, $arg) { try { (& $cmd $arg 2>$null | Select-Object -First 1) } catch { $null } }
$so = Get-CimInstance Win32_OperatingSystem
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$disco = Get-PSDrive -Name ($Raiz.Substring(0,1))
$puertos = @{}
foreach ($p in 18883, 1883, 1884) {
  $puertos["$p"] = [bool](Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue)
}
if (-not $Python) {
  $venv = Join-Path $Raiz ".tools\venv-gemelo\Scripts\python.exe"
  $Python = if (Test-Path $venv) { $venv } elseif (Get-Command py -ErrorAction SilentlyContinue) { "py" } else { "python" }
}
$modulos = & $Python -c "import sys,json,importlib.util as u;from importlib.metadata import version as v;m={k:(v(k) if u.find_spec(k.replace('-mqtt','').replace('paho','paho.mqtt')) else None) for k in ['numpy','scipy','paho-mqtt']};print(json.dumps({'python':sys.version.split()[0],**m}))" 2>$null
$cc = $null
foreach ($c in "gcc", "clang", "cc") { if (Get-Command $c -ErrorAction SilentlyContinue) { $cc = $c; break } }
$inspeccion = [ordered]@{
  fecha = (Get-Date).ToString("s")
  windows = "$($so.Caption) $($so.Version) (build $($so.BuildNumber))"
  cpu = $cpu.Name; nucleos_logicos = $cpu.NumberOfLogicalProcessors
  ram_total_gb = [math]::Round($so.TotalVisibleMemorySize / 1MB, 1)
  ram_libre_gb = [math]::Round($so.FreePhysicalMemory / 1MB, 1)
  disco_libre_gb = [math]::Round($disco.Free / 1GB, 1)
  node = Version node "--version"; npm = Version npm "--version"
  docker = Version docker "--version"
  docker_servidor = (docker version --format "{{.Server.Version}}" 2>$null)
  docker_compose = (docker compose version --short 2>$null)
  puertos_en_uso = $puertos
  python = $Python; modulos = ($modulos | ConvertFrom-Json)
  compilador_c = $cc
  rama = (git branch --show-current).Trim(); commit = (git rev-parse --short HEAD).Trim()
}
$inspeccion | ConvertTo-Json -Depth 4 | Tee-Object -FilePath (Join-Path $Salida "inspeccion-windows.json")

$faltan = @()
if (-not $inspeccion.docker_servidor) { $faltan += "Docker Desktop no está en marcha (arráncalo y espera a que diga Running)." }
if ($puertos["18883"]) { $faltan += "El puerto 18883 está ocupado: usa -e FASE8_PUERTO o libéralo." }
if (-not $cc) { $faltan += "No hay compilador de C (gcc de MinGW-w64, p. ej. MSYS2 o w64devkit). La placa simulada lo necesita." }
$m = $inspeccion.modulos
if (-not $m -or -not $m.numpy -or -not $m.scipy -or -not $m.'paho-mqtt') {
  if ($PrepararEntorno) {
    Titulo "Preparando .tools\venv-gemelo"
    & py -3.12 -m venv (Join-Path $Raiz ".tools\venv-gemelo")
    $Python = Join-Path $Raiz ".tools\venv-gemelo\Scripts\python.exe"
    & $Python -m pip install -r plataforma\servicios\gemelo_virtual\requirements.txt
  } else {
    $faltan += "Faltan numpy/scipy/paho-mqtt en $Python. Vuelve a ejecutar con -PrepararEntorno (crea .tools\venv-gemelo; no toca otros entornos)."
  }
}
if ($faltan.Count -gt 0) {
  Titulo "No se puede continuar"
  $faltan | ForEach-Object { Write-Host " - $_" -ForegroundColor Yellow }
  exit 4
}
if ($SoloInspeccion) { exit 0 }

# ── Fases 2-5: broker, integración, validación y reproducibilidad ────────────
Titulo "Fases 2-5 - cadena con Mosquitto real"
Push-Location plataforma\servicios
$env:PYTHONPATH = (Get-Location).Path
$env:CC = $cc
try {
  & $Python -m gemelo_virtual.fase8 --corridas $Corridas --python-mqtt $Python
  $codigo = $LASTEXITCODE
} finally { Pop-Location }
Write-Host ""
if ($codigo -eq 0) {
  Write-Host "Terminado. Resultados en plataforma\fase8\resultados\ (envíalos o súbelos a la rama)." -ForegroundColor Green
} else {
  Write-Host "La fase 8 registró errores (código $codigo): revisa informe.json en plataforma\fase8\resultados\." -ForegroundColor Red
}
exit $codigo
