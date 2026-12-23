param(
    [switch]$Uninstall,
    [switch]$NoRelaunch
)

$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$patcher = Join-Path $scriptDir 'patch-asar.mjs'
$agyExe = Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe'
$asarPath = Join-Path $env:LOCALAPPDATA 'Programs\antigravity\resources\app.asar'

Write-Host "[abbr-hover] Stopping Antigravity processes..."
$procs = Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue
if ($procs) {
    $procs | ForEach-Object { try { $_.CloseMainWindow() | Out-Null } catch {} }
    Start-Sleep -Milliseconds 800
    Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
}
Get-Process -Name 'language_server' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue

for ($i = 0; $i -lt 20; $i++) {
    if (-not (Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue)) {
        break
    }
    Start-Sleep -Milliseconds 500
}

if ($Uninstall) {
    Write-Host "[abbr-hover] Uninstalling patch (preserving other plugins)..."
    & node $patcher uninstall --asar $asarPath
} else {
    Write-Host "[abbr-hover] Installing/updating patch..."
    & node $patcher install --asar $asarPath
}

if ($LASTEXITCODE -ne 0) {
    throw "patch-asar.mjs exited with code $LASTEXITCODE"
}

Write-Host "[abbr-hover] Current status:"
& node $patcher status --asar $asarPath

if (-not $NoRelaunch -and (Test-Path $agyExe)) {
    Write-Host "[abbr-hover] Relaunching Antigravity..."
    Start-Process -FilePath $agyExe
}
Write-Host "[abbr-hover] Done."
