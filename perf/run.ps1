param(
    [string]$OutSubDir = "final",
    [string[]]$Scenarios = @("listing", "detail", "mixed-0.1", "mixed-5"),
    [int[]]$Rates = @(),
    [string[]]$Modes = @("false", "true"),
    [int]$Repeats = 3,
    [int]$WarmupSec = 30,
    [int]$MeasuredSec = 120,
    [switch]$HotOnly,
    [switch]$Resume
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$ComposeFile = Join-Path $RepoRoot "docker-compose.perf.yml"
$Project = "buyora-perf"
$OutDir = Join-Path $PSScriptRoot "results\$OutSubDir"
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$ScenarioMap = @{
    "listing"   = @{ Script = "listing.js";      Prewarm = "listing"; DefaultRates = @(50, 100, 250) }
    "detail"    = @{ Script = "detail.js";       Prewarm = "detail";  DefaultRates = @(100, 250, 500) }
    "mixed-0.1" = @{ Script = "mixed-normal.js"; Prewarm = "both";    DefaultRates = @(100, 175, 250) }
    "mixed-5"   = @{ Script = "mixed-stress.js"; Prewarm = "both";    DefaultRates = @(50, 100, 200) }
}

$PersistentContainers = @(
    "buyora-perf-mongo-perf-1",
    "buyora-perf-redis-perf-1",
    "buyora-perf-backend-1",
    "buyora-perf-nginx-perf-1"
)
$ProbeContainer = "buyora-perf-mongo-probe"

function Ensure-MongoProbe {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $running = docker inspect -f "{{.State.Running}}" $ProbeContainer 2>$null
    $ErrorActionPreference = $prevEap
    if ($running -eq "true") { return }
    docker rm -f $ProbeContainer 2>$null | Out-Null
    Write-Host ">>> Starting unthrottled Mongo opcounters probe container..." -ForegroundColor Cyan
    docker run -d --name $ProbeContainer `
        --network "${Project}_perf_net" `
        -e "MONGODB_URI=mongodb://mongo-perf:27017" `
        -v "${PSScriptRoot}:/app/perf:ro" `
        -w /app `
        buyora-perf-seed sleep infinity | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Failed to start $ProbeContainer" }
}

function Parse-CpuStat([string[]]$Lines) {
    $map = @{}
    foreach ($line in $Lines) {
        if ($line -match '^(\S+)\s+(\d+)$') {
            $map[$matches[1]] = [double]$matches[2]
        }
    }
    return $map
}

function Get-ContainerCpuStat([string]$Name) {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $out = docker exec $Name cat /sys/fs/cgroup/cpu.stat 2>$null
        if ($LASTEXITCODE -ne 0 -or -not $out) { return $null }
        return Parse-CpuStat $out
    } finally {
        $ErrorActionPreference = $prevEap
    }
}

function Get-RedisStats {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $raw = docker compose -p $Project -f $ComposeFile exec -T redis-perf redis-cli INFO stats 2>$null
        $res = @{}
        foreach ($line in $raw) {
            if ($line -match '^(keyspace_hits|keyspace_misses|total_commands_processed):(\d+)') {
                $res[$matches[1]] = [double]$matches[2]
            }
        }
        return $res
    } finally {
        $ErrorActionPreference = $prevEap
    }
}

# Run outside mongo-perf's throttled cgroup so snapshots never stall under Mongo CPU saturation.
function Get-MongoOpcounters {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $raw = docker exec $ProbeContainer node /app/perf/opcounters.js 2>$null
        $jsonLine = ($raw | Where-Object { $_ -match '^\{' } | Select-Object -Last 1)
        if (-not $jsonLine) { return $null }
        return $jsonLine | ConvertFrom-Json
    } finally {
        $ErrorActionPreference = $prevEap
    }
}

function Read-SharedText([string]$Path) {
    if (-not (Test-Path $Path)) { return "" }
    $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    try {
        $sr = New-Object System.IO.StreamReader($fs)
        return $sr.ReadToEnd()
    } finally {
        $fs.Dispose()
    }
}

function Parse-MemToMiB([string]$MemStr) {
    $used = ($MemStr -split '/')[0].Trim()
    if ($used -match '^([\d.]+)\s*GiB$') { return [double]$matches[1] * 1024 }
    if ($used -match '^([\d.]+)\s*MiB$') { return [double]$matches[1] }
    if ($used -match '^([\d.]+)\s*KiB$') { return [double]$matches[1] / 1024 }
    if ($used -match '^([\d.]+)\s*B$')   { return [double]$matches[1] / (1024 * 1024) }
    return 0
}

function Compute-CpuDelta($StartStat, $EndStat, [double]$ElapsedSec) {
    if (-not $StartStat -or -not $EndStat) { return $null }
    $dUsage = ($EndStat['usage_usec'] - $StartStat['usage_usec'])
    $dPeriods = ($EndStat['nr_periods'] - $StartStat['nr_periods'])
    $dThrottled = ($EndStat['nr_throttled'] - $StartStat['nr_throttled'])
    $dThrottledUsec = ($EndStat['throttled_usec'] - $StartStat['throttled_usec'])
    return [ordered]@{
        elapsedSec        = [math]::Round($ElapsedSec, 3)
        deltaUsageUsec    = $dUsage
        avgCoresUsed      = if ($ElapsedSec -gt 0) { [math]::Round(($dUsage / 1e6) / $ElapsedSec, 4) } else { $null }
        deltaNrPeriods    = $dPeriods
        deltaNrThrottled  = $dThrottled
        throttlePct       = if ($dPeriods -gt 0) { [math]::Round((100.0 * $dThrottled) / $dPeriods, 3) } else { 0 }
        throttledSec      = [math]::Round($dThrottledUsec / 1e6, 4)
    }
}

$CurrentCacheMode = $null
function Ensure-BackendMode([string]$Mode) {
    if ($script:CurrentCacheMode -eq $Mode) { return }
    Write-Host ">>> Switching backend CACHE_ENABLED=$Mode ..." -ForegroundColor Cyan
    $env:CACHE_ENABLED = $Mode
    $env:RATE_LIMIT_BYPASS = "true"
    docker compose -p $Project -f $ComposeFile up -d --no-build --wait backend | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Failed to recreate backend with CACHE_ENABLED=$Mode" }
    docker compose -p $Project -f $ComposeFile exec -T nginx-perf nginx -s reload | Out-Null
    Start-Sleep -Seconds 1
    $script:CurrentCacheMode = $Mode
}

Ensure-MongoProbe

# Build run plan: strictly alternate modes for each (scenario, rate, repeat).
$RunPlan = @()
foreach ($scenario in $Scenarios) {
    if (-not $ScenarioMap.ContainsKey($scenario)) { throw "Unknown scenario: $scenario" }
    $scenarioRates = if ($Rates.Count -gt 0) { $Rates } else { $ScenarioMap[$scenario].DefaultRates }
    foreach ($rate in $scenarioRates) {
        for ($rep = 1; $rep -le $Repeats; $rep++) {
            $orderedModes = if ($rep % 2 -eq 0 -and $Modes.Count -eq 2) { @($Modes[1], $Modes[0]) } else { $Modes }
            foreach ($mode in $orderedModes) {
                $modeLabel = if ($mode -eq "true") { "cache-on" } else { "cache-off" }
                $suffix = if ($HotOnly) { "_hotonly" } else { "" }
                $runId = "${scenario}${suffix}_${rate}rps_${modeLabel}_r${rep}"
                $RunPlan += [PSCustomObject]@{
                    RunId    = $runId
                    Scenario = $scenario
                    Rate     = $rate
                    Mode     = $mode
                    Repeat   = $rep
                    Script   = $ScenarioMap[$scenario].Script
                    Prewarm  = $ScenarioMap[$scenario].Prewarm
                }
            }
        }
    }
}

Write-Host "Total planned runs: $($RunPlan.Count) (outDir=$OutDir, warmup=${WarmupSec}s, measured=${MeasuredSec}s, hotOnly=$HotOnly)" -ForegroundColor Green

$idx = 0
foreach ($run in $RunPlan) {
    $idx++
    $metaPath = Join-Path $OutDir "$($run.RunId).meta.json"
    $k6Path = Join-Path $OutDir "$($run.RunId).k6.json"
    if ($Resume -and (Test-Path $metaPath) -and (Test-Path $k6Path)) {
        Write-Host "[$idx/$($RunPlan.Count)] SKIP (exists): $($run.RunId)" -ForegroundColor DarkGray
        continue
    }

    Write-Host "`n[$idx/$($RunPlan.Count)] START: $($run.RunId)" -ForegroundColor Yellow
    Ensure-BackendMode $run.Mode

    # Flush Redis between every run.
    docker compose -p $Project -f $ComposeFile exec -T redis-perf redis-cli FLUSHALL | Out-Null

    # Pre-warm hot keys identically across cache-on and cache-off runs.
    docker compose -p $Project -f $ComposeFile --profile loadtest run --rm --no-deps `
        -e "PREWARM_TARGET=$($run.Prewarm)" `
        k6 run --quiet /perf/k6/prewarm.js | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Pre-warm failed for $($run.RunId)" }

    $k6Name = "buyora-perf-k6-run"
    docker rm -f $k6Name 2>$null | Out-Null

    $stdoutLog = Join-Path $OutDir "$($run.RunId).stdout.log"
    $stderrLog = Join-Path $OutDir "$($run.RunId).stderr.log"
    $k6CpuEndHost = Join-Path $OutDir "$($run.RunId).k6.cpu.end"
    $k6CpuEndContainer = "/perf/results/$OutSubDir/$($run.RunId).k6.cpu.end"
    $k6OutContainer = "/perf/results/$OutSubDir/$($run.RunId).k6.json"
    foreach ($f in @($stdoutLog, $stderrLog, $k6CpuEndHost)) {
        if (Test-Path $f) { Remove-Item $f -Force }
    }

    $hotOnlyVal = if ($HotOnly) { "true" } else { "false" }
    $dockerArgs = @(
        "compose", "-p", $Project, "-f", $ComposeFile, "--profile", "loadtest",
        "run", "--rm", "--no-deps", "--name", $k6Name,
        "--entrypoint", "sh",
        "-e", "RATE=$($run.Rate)",
        "-e", "WARMUP_SEC=$WarmupSec",
        "-e", "MEASURED_SEC=$MeasuredSec",
        "-e", "CACHE_MODE=$($run.Mode)",
        "-e", "HOT_ONLY=$hotOnlyVal",
        "-e", "RUN_ID=$($run.RunId)",
        "-e", "OUT_PATH=$k6OutContainer",
        "k6", "/perf/k6/run-with-cpu.sh", "/perf/k6/$($run.Script)", $k6CpuEndContainer
    )

    $proc = Start-Process -FilePath "docker" -ArgumentList $dockerArgs `
        -WorkingDirectory $RepoRoot `
        -RedirectStandardOutput $stdoutLog `
        -RedirectStandardError $stderrLog `
        -PassThru -NoNewWindow
    $null = $proc.Handle

    # Wait for k6 measured phase marker.
    $markerTimeout = (Get-Date).AddSeconds($WarmupSec + 60)
    $measuredStarted = $false
    while (-not $proc.HasExited -and (Get-Date) -lt $markerTimeout) {
        $errText = Read-SharedText $stderrLog
        $outText = Read-SharedText $stdoutLog
        if ($errText -match "__PHASE_MEASURED_START__" -or $outText -match "__PHASE_MEASURED_START__") {
            $measuredStarted = $true
            break
        }
        Start-Sleep -Milliseconds 200
    }

    $tStart = Get-Date
    $cpuStart = @{}
    $redisStart = $null
    $mongoStart = $null
    if ($measuredStarted) {
        foreach ($c in ($PersistentContainers + @($k6Name))) {
            $cpuStart[$c] = Get-ContainerCpuStat $c
        }
        $redisStart = Get-RedisStats
        $mongoStart = Get-MongoOpcounters
    } else {
        Write-Warning "  Did not observe __PHASE_MEASURED_START__ before exit/timeout for $($run.RunId)"
    }

    $statsSamples = @{}
    foreach ($c in ($PersistentContainers + @($k6Name))) { $statsSamples[$c] = @() }

    while (-not $proc.HasExited) {
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            $lines = docker stats --no-stream --format "{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}" @($PersistentContainers + @($k6Name)) 2>$null
        } finally {
            $ErrorActionPreference = $prevEap
        }
        foreach ($l in $lines) {
            $parts = $l -split '\|'
            if ($parts.Count -ge 3 -and $statsSamples.ContainsKey($parts[0])) {
                $cpuVal = [double]($parts[1].TrimEnd('%'))
                $memMiB = Parse-MemToMiB $parts[2]
                $statsSamples[$parts[0]] += [PSCustomObject]@{ cpu = $cpuVal; memMiB = $memMiB }
            }
        }
        Start-Sleep -Milliseconds 1500
    }

    $proc.WaitForExit()
    $tEnd = Get-Date
    $elapsedSec = ($tEnd - $tStart).TotalSeconds
    $exitCode = $proc.ExitCode

    $cpuEnd = @{}
    foreach ($c in $PersistentContainers) {
        $cpuEnd[$c] = Get-ContainerCpuStat $c
    }
    if (Test-Path $k6CpuEndHost) {
        $cpuEnd[$k6Name] = Parse-CpuStat (Get-Content $k6CpuEndHost)
    }

    $redisEnd = Get-RedisStats
    $mongoEnd = Get-MongoOpcounters

    $cpuSummary = [ordered]@{}
    foreach ($c in ($PersistentContainers + @($k6Name))) {
        $key = if ($c -eq $k6Name) { "k6" } else { $c -replace '^buyora-perf-', '' -replace '-1$', '' }
        $samp = $statsSamples[$c]
        $avgCpuPct = if ($samp.Count -gt 0) { [math]::Round(($samp | Measure-Object -Property cpu -Average).Average, 2) } else { $null }
        $maxCpuPct = if ($samp.Count -gt 0) { [math]::Round(($samp | Measure-Object -Property cpu -Maximum).Maximum, 2) } else { $null }
        $maxMemMiB = if ($samp.Count -gt 0) { [math]::Round(($samp | Measure-Object -Property memMiB -Maximum).Maximum, 2) } else { $null }
        $cpuSummary[$key] = [ordered]@{
            cgroup           = Compute-CpuDelta $cpuStart[$c] $cpuEnd[$c] $elapsedSec
            dockerStatsCount = $samp.Count
            avgCpuPct        = $avgCpuPct
            maxCpuPct        = $maxCpuPct
            maxMemMiB        = $maxMemMiB
        }
    }

    $redisDelta = $null
    if ($redisStart -and $redisEnd -and $redisStart.Count -gt 0 -and $redisEnd.Count -gt 0) {
        $hits = ([double]$redisEnd['keyspace_hits'] - [double]$redisStart['keyspace_hits'])
        $misses = ([double]$redisEnd['keyspace_misses'] - [double]$redisStart['keyspace_misses'])
        $cmds = ([double]$redisEnd['total_commands_processed'] - [double]$redisStart['total_commands_processed'])
        $redisDelta = [ordered]@{
            keyspaceHits   = $hits
            keyspaceMisses = $misses
            hitRatio       = if (($hits + $misses) -gt 0) { [math]::Round($hits / ($hits + $misses), 4) } else { $null }
            totalCommands  = $cmds
        }
    }

    $mongoDelta = $null
    if ($mongoStart -and $mongoEnd) {
        $mongoDelta = [ordered]@{
            insert  = [double]$mongoEnd.insert - [double]$mongoStart.insert
            query   = [double]$mongoEnd.query - [double]$mongoStart.query
            update  = [double]$mongoEnd.update - [double]$mongoStart.update
            delete  = [double]$mongoEnd.delete - [double]$mongoStart.delete
            getmore = [double]$mongoEnd.getmore - [double]$mongoStart.getmore
            command = [double]$mongoEnd.command - [double]$mongoStart.command
        }
    }

    $meta = [ordered]@{
        runId            = $run.RunId
        scenario         = $run.Scenario
        hotOnly          = [bool]$HotOnly
        cacheEnabled     = ($run.Mode -eq "true")
        targetRps        = $run.Rate
        repeat           = $run.Repeat
        warmupSec        = $WarmupSec
        measuredSec      = $MeasuredSec
        measuredStarted  = $measuredStarted
        k6ExitCode       = $exitCode
        capturedAt       = (Get-Date).ToUniversalTime().ToString("o")
        windowElapsedSec = [math]::Round($elapsedSec, 3)
        redisDelta       = $redisDelta
        mongoDelta       = $mongoDelta
        containers       = $cpuSummary
    }
    $metaJson = $meta | ConvertTo-Json -Depth 6
    [System.IO.File]::WriteAllText($metaPath, $metaJson, (New-Object System.Text.UTF8Encoding($false)))

    if ($exitCode -eq 0 -and (Test-Path $k6Path)) {
        $stdoutSummary = (Get-Content $stdoutLog | Where-Object { $_ -match '^\{' } | Select-Object -Last 1)
        Write-Host "  DONE: $stdoutSummary" -ForegroundColor Green
        # Keep any stale-read diagnostics if printed.
        $staleLines = Get-Content $stderrLog -ErrorAction SilentlyContinue | Select-String "__RAU_STALE_"
        if ($staleLines) {
            $staleLines | ForEach-Object { Write-Warning "  $_" }
        }
        Remove-Item $stdoutLog, $stderrLog, $k6CpuEndHost -ErrorAction SilentlyContinue
    } else {
        Write-Warning "  FAILED or missing output for $($run.RunId) (exit=$exitCode). Logs kept in $OutDir"
    }
}

Write-Host "`nAll $($RunPlan.Count) planned runs finished. Results in $OutDir" -ForegroundColor Green
