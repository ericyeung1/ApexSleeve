param(
    [string]$SourceDir = "G:\My Drive\project\Backtest\results",
    [string]$Container = "apexsleeve-bybit-bot",
    [string]$TargetDir = "/app/backtest-results",
    [int]$IntervalSec = 10,
    [switch]$Once
)

# Allow passing either ...\Backtest or ...\Backtest\results
if (Test-Path (Join-Path $SourceDir "results")) {
    $SourceDir = Join-Path $SourceDir "results"
}

function Get-FolderSignature {
    param([string]$Path)
    $items = Get-ChildItem -Path $Path -Recurse -File -ErrorAction SilentlyContinue |
        Sort-Object FullName |
        ForEach-Object { "$($_.FullName)|$($_.Length)|$($_.LastWriteTimeUtc.Ticks)" }
    return ($items -join "`n")
}

function Sync-Now {
    if (-not (Test-Path $SourceDir)) {
        Write-Warning "Source directory not found: $SourceDir"
        return $false
    }
    $running = docker inspect -f "{{.State.Running}}" $Container 2>$null
    if ($running -ne "true") {
        Write-Warning "Container '$Container' is not running yet; will retry."
        return $false
    }
    $ts = Get-Date -Format "HH:mm:ss"
    docker cp "$SourceDir\." "${Container}:${TargetDir}" | Out-Null
    if ($LASTEXITCODE -eq 0) {
        Write-Host "[$ts] Synced $SourceDir -> ${Container}:${TargetDir}"
        return $true
    }
    Write-Warning "[$ts] docker cp failed (exit $LASTEXITCODE)"
    return $false
}

$lastSig = ""
if ($Once) {
    [void](Sync-Now)
    exit 0
}

Write-Host "Watching $SourceDir every ${IntervalSec}s -> ${Container}:${TargetDir} (Ctrl+C to stop)"
while ($true) {
    $sig = Get-FolderSignature -Path $SourceDir
    if ($sig -ne $lastSig -and $sig.Length -gt 0) {
        if (Sync-Now) {
            $lastSig = $sig
        }
    }
    Start-Sleep -Seconds $IntervalSec
}
