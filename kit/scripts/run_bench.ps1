# One build on one console, the actiVIty fair test (since 11 Dec 2026; fair\fair.ps1 says what it is):
# the game's own Series S or Series X settings (60 fps for every build), every build-side shortcut off.
# Passes (as before): 180 s warm-up on each save, then 300 s measured on each save with a screenshot every 10 s,
# then 300 s more in the open world with ray tracing at its lowest (openworld-rtoff). Fresh save copy each pass.
# A pass that crashes is not given up: short probe runs (120 s) find the fair switch the build can't take, that
# switch gets the build's own default back (written down in fair.json: the actiVIty team takes points off for it)
# and the pass runs again. If the build can't take the console settings themselves, it runs on its own settings,
# also written down. If it crashes on its own defaults too, that crash is the result.
# At the end: site.json (frame times, memory, ray tracing), fair.json (did the console values hold, shortcuts
# found, what was restored, picture detail), contact sheets.
param(
    [Parameter(Mandatory)][string]$Name, [Parameter(Mandatory)][string]$Play, [string]$Proc = 'victory',
    [string]$DataEnv = 'BENCH_DATA_DIR', [int]$WorldTimeout = 2400, [string]$Preload, [switch]$Mandatory,
    [ValidateSet('series-s', 'series-x')][string]$Console = 'series-s', [string]$Rt = 'none',
    [string[]]$Restore = @(), [string]$RestoreWhy = 'found on an earlier run'   # switches already known to fail: their default from the start
)
. (Join-Path $PSScriptRoot '..\config.ps1')
. (Join-Path $PSScriptRoot 'rt_profiles.ps1')
. (Join-Path $Kit 'fair\fair.ps1')
$out = Join-Path $Kit "results\$Name"
$b = Join-Path $PSScriptRoot 'bench.ps1'
$build = $Name -replace '-s[sx](-[^-]+)?$', ''   # a re-run's suffix too (vodka-ss-055, shadder-ss-2)
$info = Get-Content (Join-Path $BuildsDir "build-info\$build.json") -Raw -ErrorAction SilentlyContinue | ConvertFrom-Json
$prefixes = @($info.prefixes | Where-Object { $_ })
if (-not $prefixes.Count) {
    $prefixes = @(if ("$($info.envPrefix)") { "$($info.envPrefix)" } elseif ($info.family -eq 'victory') { 'VICTORY' } else { 'LARP' })
    'NOTE: this build was set up by an older kit: run "1 - Setup.cmd" again so it gets the read-back.'
}
$logDir = Join-Path $Kit "gamelogs\$(if ($info -and $info.launcher -and $info.launcher -ne 'auto') { $info.launcher } else { $build })"
$srcPro = Join-Path $Kit 'saves\prologue'; $srcOw = Join-Path $Kit 'saves\openworld'
$rtOn = Get-RtSetup $Rt 'on'; $rtOff = Get-RtSetup $Rt 'off'
$rtLowIni = [ordered]@{ bvh_quality = 'low'; rt_directional_shadows = 'low'; rt_local_shadows = 'low'; rt_lod_light_shadows = 'off'; rt_dynamic_shadows = 'off' }
$restored = [System.Collections.Generic.List[string]]::new()
$restores = [System.Collections.Generic.List[object]]::new()
$script:own = $false
foreach ($r in $Restore) { if ($r) { $restored.Add($r); $restores.Add([ordered]@{ switch = $r; pass = 'all'; why = $RestoreWhy }) } }
function Pre { if ($Preload) { "$(Get-Date -Format HH:mm:ss) preload"; & powershell -ExecutionPolicy Bypass -File ('"' + $Preload + '"') *>&1 | Select-Object -Last 3 } }

# Frame-time gate: after a measured pass there must be real frames, or PresentMon is broken (FrameView 1.9's 0-byte
# capture) or the run is not privileged. Abort the whole run so later passes and a frame-less zip are never produced.
function Assert-Frames([string]$tag, [string]$outDir) {
    $csv = Join-Path $outDir "$tag.frames.csv"
    $rows = 0
    if (Test-Path -LiteralPath $csv) {
        try { $rows = @(Import-Csv -LiteralPath $csv -ErrorAction Stop).Count } catch { $rows = 0 }
        if ($rows -lt 2) {
            $lines = @(Get-Content -LiteralPath $csv -ErrorAction SilentlyContinue | Where-Object { $_.Trim() })
            if ($lines.Count -ge 3) { $rows = $lines.Count - 1 }
        }
    }
    if ($rows -lt 2) {
        $j = Get-Content (Join-Path $outDir "$tag.json") -Raw -ErrorAction SilentlyContinue | ConvertFrom-Json
        if ($j -and (($j.reached_world -eq $false) -or $j.crashed)) {
            "$(Get-Date -Format HH:mm:ss) NOTE: pass '$tag' recorded no frames, but it crashed or never reached the world: that is the crash result, not a PresentMon failure."
            return
        }
        $pmLog = Join-Path $outDir "$tag.presentmon.log"
        $said = @(Get-Content -LiteralPath $pmLog -ErrorAction SilentlyContinue | Where-Object { $_.Trim() } | Select-Object -First 2) -join ' / '
        $msg = "STOP: no frame times for pass '$tag' ($rows frame row(s) in $csv). PresentMon recorded nothing."
        if ($said) { $msg += " PresentMon said: $($said.Trim())" }
        $msg += " Check the elevation gate (Administrator or Performance Log Users) and that $BenchPresentMon is Intel PresentMon 2.x. See $pmLog."
        throw $msg
    }
}

# One pass. The console's own ray tracing in the measured passes (plus the build's switch turned on, for builds
# that have one); the -Low pass turns it to its lowest.
function Bench([string]$src, [string]$tag, [int]$secs, [int]$shotEvery, [switch]$Low, [string[]]$Restore) {
    if ($null -eq $Restore) { $Restore = @($restored) }
    $dd = "$out\data_$($tag -replace '-probe\d+$', '')"
    robocopy $src $dd /MIR /NJH /NJS /NFL /NDL | Out-Null
    Remove-Item "$out\shots_$tag" -Recurse -Force -ErrorAction SilentlyContinue
    if ($script:own) { Remove-Item (Join-Path $dd '7952987A\settings.ini') -ErrorAction SilentlyContinue }
    else { Set-FairIni $dd $Console; if ($Low) { Set-LarpIni $dd $rtLowIni } }
    $envs = @(Get-FairEnv $prefixes $Console -Restore $Restore)
    if ($Low) { $envs += @($rtOff.Env) } elseif ($Rt -like 'env:*') { $envs += @($rtOn.Env) }
    $label = if ($Low) { $rtOff.Label } elseif ($script:own) { 'the build''s own settings' } else { "$Console console settings" }
    & $b -Play $Play -Proc $Proc -DataEnv $DataEnv -DataDir $dd -Out $out -Tag $tag -Seconds $secs -ShotEvery $shotEvery `
        -WorldTimeout $WorldTimeout -Console $Console -ExtraEnv $envs -RayTracing $label | Out-Host
    Copy-Item "$logDir\play.log" "$out\$tag.game.log" -Force -ErrorAction SilentlyContinue
    Copy-Item "$logDir\play.log.err" "$out\$tag.game.err.log" -Force -ErrorAction SilentlyContinue
    $r = Get-Content "$out\$tag.json" -Raw -ErrorAction SilentlyContinue | ConvertFrom-Json
    # A black picture is a failure too (the switch behind it is looked for as for a crash).
    if ($r -and $r.reached_world -and -not $r.crashed -and (Test-FairBlack "$out\shots_$tag")) { Write-Host "  $tag drew a black picture"; return $false }
    [bool]($r -and $r.reached_world -and -not $r.crashed)
}
# Which fair switch can't the build take? Each probe restores half of the ones left.
function Find-Culprit([string]$src, [string]$tag) {
    $list = @(Get-FairForced $prefixes $Console | Where-Object { $_ -notin $restored })
    if (-not $list.Count) { return $null }
    $i = 0
    if (-not (Bench $src "$tag-probe$i" 120 120 -Restore (@($restored) + $list))) { return $null }
    while ($list.Count -gt 1) {
        $i++; $half = @($list[0..([math]::Floor($list.Count / 2) - 1)])
        if (Bench $src "$tag-probe$i" 120 120 -Restore (@($restored) + $half)) { $list = $half } else { $list = @($list | Where-Object { $_ -notin $half }) }
    }
    $list[0]
}
function Pass([string]$src, [string]$tag, [int]$secs, [int]$shotEvery, [switch]$Low) {
    for ($round = 1; $round -le 4; $round++) {
        if (Bench $src $tag $secs $shotEvery -Low:$Low) { return }
        # Still compiling shaders when the world timeout ran out (vigilante, GimzzyLarp: ~70,000 pipelines on the first start)
        # is not a crash: the cache is kept, so the pass runs again (up to 3 times) before any fair switch is blamed.
        $j = Get-Content "$out\$tag.json" -Raw -ErrorAction SilentlyContinue | ConvertFrom-Json
        $cl = Get-Content "$out\$tag.game.err.log" -ErrorAction SilentlyContinue | Select-String 'compiles: (\d+) running.*?(\d+) started' | Select-Object -Last 1
        if ($j -and -not $j.crashed -and $j.end -eq 'never reached the world' -and $cl -and [int]$cl.Matches[0].Groups[2].Value -ge 5000 -and $script:compileRetries -lt 3) {
            $script:compileRetries++
            "$(Get-Date -Format HH:mm:ss) $tag never reached the world while still compiling shaders ($($cl.Matches[0].Groups[2].Value) started): cache kept, same pass again (retry $script:compileRetries of 3, no switch blamed)"
            $round--; continue
        }
        "$(Get-Date -Format HH:mm:ss) $tag crashed, never reached the world or drew a black picture: looking for the cause"
        if (-not $script:own) {
            $c = Find-Culprit $src $tag
            if ($c) {
                "  it can't take the fair value of ${c}: back to the build's own default, pass runs again"
                $restored.Add($c); $restores.Add([ordered]@{ switch = $c; pass = $tag }); continue
            }
            "  it crashes with every fair switch restored too: running on the build's own settings instead of the console's"
            $script:own = $true; $restores.Add([ordered]@{ switch = 'console settings (settings.ini)'; pass = $tag }); continue
        }
        "  it crashes on its own defaults too: that crash is the result"; return
    }
}

New-Item -ItemType Directory -Force $out | Out-Null
"$(Get-Date -Format HH:mm:ss) START $Name (fair test: $Console console settings at 60 fps, shortcuts off; settings names $($prefixes -join ', '); ray tracing switch $Rt)"
if ($Play -like '*_watch.ps1') { & $Play -Out $out; "$(Get-Date -Format HH:mm:ss) TEST DONE: $out"; return }
Pre
Pass $srcPro 'prologue-warm' 180 60
Assert-Frames 'prologue-warm' $out
Pass $srcOw 'openworld-warm' 180 60
Pre
Pass $srcPro 'prologue' 300 10
Assert-Frames 'prologue' $out
Pass $srcOw 'openworld' 300 10
Pre
Pass $srcOw 'openworld-rtoff' 300 30 -Low

# Picture detail and the fair check.
& (Join-Path $Kit 'fair\shot_stats.ps1') -Run $out
Write-FairCheck $out $Console $restores $script:own
# The website's parts: frame times and memory from the open-world run, ray tracing console vs lowest.
$j = { param($t) Get-Content "$out\$t.json" -Raw -ErrorAction SilentlyContinue | ConvertFrom-Json }
$main = & $j 'openworld'; $off = & $j 'openworld-rtoff'
$site = [ordered]@{
    consoleProfile = $Console; standard = 'fair test: console settings at 60 fps, shortcuts off'
    frameTime = [ordered]@{ source = $main.frame_time_source; totalFrames = $main.total_frames; medianMs = $main.median_ms; p90Ms = $main.p90_ms
        p95Ms = $main.p95_ms; p99Ms = $main.p99_ms; over50Ms = $main.over50_ms; over100Ms = $main.over100_ms; longestMs = $main.longest_ms }
    memory = [ordered]@{ peakVramMb = $main.vram_peak_mb; avgVramMb = $main.vram_avg_mb; budgetVramMb = $main.vram_total_mb
        peakRamMb = $main.ram_ws_peak_mb; avgRamMb = $main.ram_ws_avg_mb; privateRamMb = $main.ram_private_peak_mb
        commitPeakMb = $main.system_commit_peak_mb; minFreeRamMb = $main.free_ram_min_mb }
    rayTracing = [ordered]@{ mode = "console settings vs lowest ($Rt)"; onFps = $main.avg_fps; offFps = $off.avg_fps
        onMedianMs = $main.median_ms; offMedianMs = $off.median_ms; onP99Ms = $main.p99_ms; offP99Ms = $off.p99_ms
        onVramMb = $main.vram_peak_mb; offVramMb = $off.vram_peak_mb }
}
$vr = @{}; Import-Csv "$out\openworld.vram.csv" -ErrorAction SilentlyContinue | Where-Object { [int]$_.used_mb -ge 0 } | ForEach-Object { $vr[[int]$_.t] = [int]$_.used_mb }
$rm = @{}; Import-Csv "$out\openworld.mem.csv" -ErrorAction SilentlyContinue | ForEach-Object { $rm[[int]$_.t] = [int]$_.game_ws_mb }
$site.memoryTimeline = [ordered]@{
    subtitle = 'Video memory and the game''s RAM (working set) every 5 s of the open-world run.'
    budgetGb = if ($main.vram_total_mb -gt 0) { [math]::Round($main.vram_total_mb / 1024, 1) } else { $null }
    points = @(($vr.Keys + $rm.Keys) | Sort-Object -Unique | ForEach-Object {
        $p = [ordered]@{ label = '{0}:{1:D2}' -f [math]::Floor($_ / 60), ($_ % 60) }
        if ($vr.ContainsKey($_)) { $p.vramGb = [math]::Round($vr[$_] / 1024, 2) }
        if ($rm.ContainsKey($_)) { $p.ramGb = [math]::Round($rm[$_] / 1024, 2) }
        $p })
}
$site | ConvertTo-Json -Depth 5 | Set-Content "$out\site.json" -Encoding ascii
foreach ($t in 'prologue', 'openworld') { & (Join-Path $PSScriptRoot 'sheet.ps1') -Dir "$out\shots_$t" -Out "$out\sheet_$t.png" }
'prologue', 'openworld', 'openworld-rtoff' | ForEach-Object { $r = & $j $_
    if ($r) { "$_ rt=$($r.ray_tracing) world=$($r.reached_world) avg=$($r.avg_fps) max=$($r.max_fps) freezes=$($r.freezes) crashed=$($r.crashed) p99=$($r.p99_ms) ms frames=$($r.frame_time_source) vram=$($r.vram_peak_mb) MB" } }
"$(Get-Date -Format HH:mm:ss) TEST DONE: $out"
