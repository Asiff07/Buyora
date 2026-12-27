param(
    [int]$ColdRate = 50,
    [int]$ColdDurationSec = 60,
    [int]$ColdRepeats = 3
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$ComposeFile = Join-Path $RepoRoot "docker-compose.perf.yml"
$Project = "buyora-perf"
$ColdDir = Join-Path $PSScriptRoot "results\cold"
New-Item -ItemType Directory -Force -Path $ColdDir | Out-Null

# 1. Cold-cache runs (CACHE_ENABLED=true, FLUSHALL, NO pre-warm)
Write-Host "=== COLD-CACHE RUNS (listing & detail @ ${ColdRate} RPS x ${ColdDurationSec}s, ${ColdRepeats} repeats) ===" -ForegroundColor Cyan
$env:CACHE_ENABLED = "true"
$env:RATE_LIMIT_BYPASS = "true"
docker compose -p $Project -f $ComposeFile up -d --no-build --wait backend | Out-Host
docker compose -p $Project -f $ComposeFile exec -T nginx-perf nginx -s reload | Out-Null
Start-Sleep -Seconds 1

foreach ($target in @("listing", "detail")) {
    for ($rep = 1; $rep -le $ColdRepeats; $rep++) {
        $runId = "cold_${target}_${ColdRate}rps_r${rep}"
        $outHost = Join-Path $ColdDir "$runId.k6.json"
        if (Test-Path $outHost) {
            Write-Host "SKIP (exists): $runId" -ForegroundColor DarkGray
            continue
        }
        Write-Host "`nSTART: $runId" -ForegroundColor Yellow
        docker compose -p $Project -f $ComposeFile exec -T redis-perf redis-cli FLUSHALL | Out-Null
        docker compose -p $Project -f $ComposeFile --profile loadtest run --rm --no-deps `
            -e "COLD_TARGET=$target" `
            -e "RATE=$ColdRate" `
            -e "MEASURED_SEC=$ColdDurationSec" `
            -e "RUN_ID=$runId" `
            -e "OUT_PATH=/perf/results/cold/$runId.k6.json" `
            k6 run --no-color --quiet /perf/k6/cold-cache.js | Out-Host
        if ($LASTEXITCODE -ne 0) { throw "Cold-cache run failed: $runId" }
    }
}

# 2. Deep-skip diagnostic (listing, CACHE_ENABLED=false, pages 1-20 only vs 80/20 mix)
Write-Host "`n=== DEEP-SKIP DIAGNOSTIC (listing, CACHE_ENABLED=false, 50/100/150 RPS) ===" -ForegroundColor Cyan
& (Join-Path $PSScriptRoot "run.ps1") -OutSubDir "diag-skip" -Scenarios @("listing") -Rates @(50, 100, 150) -Modes @("false") -Repeats 1 -WarmupSec 15 -MeasuredSec 45 -HotOnly -Resume
& (Join-Path $PSScriptRoot "run.ps1") -OutSubDir "diag-skip" -Scenarios @("listing") -Rates @(50, 100, 150) -Modes @("false") -Repeats 1 -WarmupSec 15 -MeasuredSec 45 -Resume

Write-Host "`nCold-cache and deep-skip diagnostics finished." -ForegroundColor Green
