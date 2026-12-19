# Build ranking bench: one run of a build on one save, the same for every build.
#   -Play      the build's launcher .ps1 (its own settings: Series S, DLSS Quality if any, no frame gen)
#   -Proc      the process name (victory, vesper, ...)
#   -DataEnv / -DataDir   the save folder for this run, passed as that environment variable
#   -Seconds   time measured in the world (from the first frame with 200+ draws)
#   -Tag       name of this run (prologue-warm, prologue, openworld-warm, openworld)
# Presses Enter on the title screens (only under 50 draws), then plays the same scripted input
# every time (stand-in pad: W forward, L camera right). Samples the window title (fps, draws)
# every second and VRAM every 5 s, takes 10 screenshots, then closes the game and writes
# <Out>\<Tag>.csv, <Tag>.vram.csv, <Tag>.mem.csv, <Tag>.frames.csv, <Tag>.json and shots_<Tag>\. Read-only on your game folder.
# Every run measures frame times, memory and the ray tracing setting (rule since 2026-12-08):
#   frame times: Intel PresentMon 2.x (tools\PresentMon.exe in the kit; Setup fetches it) records every present of the
#     game from the first world frame. Windows only allows that for an administrator or a member of
#     "Performance Log Users"; Start-Bench refuses to run without one of those, so a run never records frame_time_source = 'none'.
#   orphan sessions: a killed or crashed PresentMon leaves its named kernel ETW session (Bench_<Tag>) alive; every
#     run clears leaked Bench_* sessions, so a later pass is never starved of DxgKrnl events (empty frames.csv).
#   memory: VRAM and RAM every 5 s (as before).
#   -ExtraEnv 'NAME=value', ...: set for the game of this run only (the ray tracing off/on pass).
#   -RayTracing: what ray tracing was in this run ('on', 'off', 'as the build ships'), kept in the summary.
param(
    [Parameter(Mandatory)][string]$Play, [Parameter(Mandatory)][string]$Proc,
    [Parameter(Mandatory)][string]$DataEnv, [Parameter(Mandatory)][string]$DataDir,
    [Parameter(Mandatory)][string]$Out, [Parameter(Mandatory)][string]$Tag,
    [int]$Seconds = 300, [int]$EnterAt = 30, [int]$WorldTimeout = 420, [int]$ShotEvery = 30, [int]$StartTimeout = 300,
    [string[]]$ExtraEnv = @(), [string]$RayTracing = 'as the build ships', [string]$Console = '',
    [string]$PresentMon = ''
)
. (Join-Path $PSScriptRoot '..\config.ps1')
# C: running low (the DirectX shader cache grows there with every build): pause instead of failing a run.
if ((Get-PSDrive C).Free -lt 8GB) { New-Item -ItemType File -Force (Join-Path $PSScriptRoot '..\PAUSE') | Out-Null; Write-Host "$(Get-Date -Format HH:mm:ss) C: under 8 GB free, paused" }
# A PAUSE file in the kit folder holds the next game session until it is removed (the current one is not touched).
$pauseFile = Join-Path $PSScriptRoot '..\PAUSE'
if (Test-Path $pauseFile) { Write-Host "$(Get-Date -Format HH:mm:ss) paused before $Tag (remove PAUSE to go on)"; while (Test-Path $pauseFile) { Start-Sleep 5 }; Write-Host "$(Get-Date -Format HH:mm:ss) resumed" }
if (-not $PresentMon) { $PresentMon = $BenchPresentMon }
$pkg = Split-Path -Parent $GameExe
$shots = Join-Path $Out "shots_$Tag"
New-Item -ItemType Directory -Force -Path $Out, $shots | Out-Null
Add-Type -AssemblyName System.Drawing
if (-not ('BenchWin' -as [type])) {
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class BenchWin {
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint type);
    [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
}
'@
}
function Key([byte]$vk, [bool]$down) {
    $sc = [byte][BenchWin]::MapVirtualKey($vk, 0)
    [BenchWin]::keybd_event($vk, $sc, $(if ($down) { 0 } else { 2 }), [UIntPtr]::Zero)
}
function Focus($p) {
    $p.Refresh(); $h = $p.MainWindowHandle
    if ($h -eq [IntPtr]::Zero -or [BenchWin]::IsIconic($h)) { return $false }
    if ([BenchWin]::GetForegroundWindow() -ne $h) {
        # Windows refuses focus to a background program unless a key was just pressed: a short Alt tap first
        # (the usual workaround), so the game gets focus even when another window (such as the Claude app) is in front.
        [BenchWin]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero); [BenchWin]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
        [void][BenchWin]::SetForegroundWindow($h); Start-Sleep -Milliseconds 300
    }
    return ([BenchWin]::GetForegroundWindow() -eq $h)
}
function Get-ShotMean($b) {
    $s = 0; $n = 0
    for ($y = [int]($b.Height * 0.1); $y -lt $b.Height * 0.9; $y += 37) { for ($x = [int]($b.Width * 0.1); $x -lt $b.Width * 0.9; $x += 37) { $c = $b.GetPixel($x, $y); $s += ($c.R + $c.G + $c.B) / 3; $n++ } }
    if ($n) { $s / $n } else { 0 }
}
function Shot($p, $name) {
    if (-not (Focus $p)) { return }
    $r = New-Object BenchWin+RECT; [void][BenchWin]::GetWindowRect($p.MainWindowHandle, [ref]$r)
    $w = $r.R - $r.L; $t = $r.B - $r.T; if ($w -le 0 -or $t -le 0 -or $w -gt 8192 -or $t -gt 8192) { return }
    # A failed screenshot must never end the test: skip it and free what was made.
    $bmp = $null; $g = $null
    try {
        $bmp = New-Object Drawing.Bitmap $w, $t; $g = [Drawing.Graphics]::FromImage($bmp)
        $g.CopyFromScreen($r.L, $r.T, 0, 0, $bmp.Size)
        # A screen copy can come out black for a game the compositor hands straight to the display (flip model,
        # 11 Dec: JAXE looked fine on the stream but black here). Then the window draws itself into the picture.
        if ((Get-ShotMean $bmp) -lt 20) {
            if (-not ('BenchShot' -as [type])) { Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class BenchShot { [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags); }' }
            $b2 = New-Object Drawing.Bitmap $w, $t; $g2 = [Drawing.Graphics]::FromImage($b2); $dc = $g2.GetHdc()
            $ok = [BenchShot]::PrintWindow($p.MainWindowHandle, $dc, 2); $g2.ReleaseHdc($dc); $g2.Dispose()
            if ($ok -and (Get-ShotMean $b2) -ge 20) { $bmp.Dispose(); $bmp = $b2; "  screenshot $name taken from the window (the screen copy was black)" } else { $b2.Dispose() }
        }
        $bmp.Save("$shots\$name.png", [Drawing.Imaging.ImageFormat]::Png)
    } catch { "  screenshot $name skipped: $($_.Exception.Message)" }
    finally { if ($g) { $g.Dispose() }; if ($bmp) { $bmp.Dispose() }; [GC]::Collect() }
}
function Title($p) {
    $p.Refresh(); $s = $p.MainWindowTitle
    $fps = if ($s -match '(\d+(?:\.\d+)?) fps') { [double]$Matches[1] } elseif ($s -match '(\d+(?:\.\d+)?) native') { [double]$Matches[1] } else { -1 }  # Zip: "Zip 45 native"
    # Draws a frame; some builds title their window in French ("dessins/image").
    # "6583 draws", "6.6k draws" (KLBF Lab) or "6583 dessins" (French titles)
    $draws = if ($s -match '(\d+(?:\.\d+)?)(k?) (draws|dessins)') { [int]([double]$Matches[1] * $(if ($Matches[2]) { 1000 } else { 1 })) } else { -1 }
    return $fps, $draws
}
# The card's use and memory every 5 s, the same columns whichever card (taken from UniversalFAIRkit, Dec 2026):
# nvidia-smi on NVIDIA; amd-smi on AMD where it is installed; else Windows' own counters (any card: summed 3D
# engine use and the card's memory in use; the total is not known there, -1). A reading the source lacks is -1.
function Find-Num($node, [string[]]$names) {
    if ($null -eq $node) { return $null }
    if ($node -is [System.Collections.IEnumerable] -and $node -isnot [string]) { foreach ($x in $node) { $r = Find-Num $x $names; if ($null -ne $r) { return $r } }; return $null }
    if ($node -isnot [pscustomobject]) { return $null }
    foreach ($pr in $node.PSObject.Properties) {
        if (($pr.Name -replace '[^A-Za-z0-9]', '').ToLower() -in $names) {
            $v = $pr.Value; if ($v -is [pscustomobject] -and $v.PSObject.Properties['value']) { $v = $v.value }
            if ("$v" -match '^\s*(-?[\d.]+)') { return [double]$Matches[1] }
        }
    }
    foreach ($pr in $node.PSObject.Properties) { $r = Find-Num $pr.Value $names; if ($null -ne $r) { return $r } }
    $null
}
function Gpu {
    $q = & nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits 2>$null
    if ("$q" -match '(\d+),\s*(\d+),\s*(\d+)') { return [int]$Matches[1], [int]$Matches[2], [int]$Matches[3], 'nvidia-smi' }
    if (Get-Command amd-smi -ErrorAction SilentlyContinue) {
        try {
            $j = (& amd-smi metric --gpu 0 --usage --mem-usage --json 2>$null | Out-String) | ConvertFrom-Json
            $u = Find-Num $j @('gfxactivity', 'gpuutil', 'gpuutilization', 'gpuusage', 'gfxutilization')
            $used = Find-Num $j @('vramused', 'usedvram', 'memoryused', 'memused'); $tot = Find-Num $j @('vramtotal', 'totalvram', 'memorytotal', 'memtotal')
            # amd-smi gives memory in MB on some versions and in bytes on others.
            if ($used -gt 1048576) { $used = $used / 1MB }; if ($tot -gt 1048576) { $tot = $tot / 1MB }
            if ($null -ne $used) { return $(if ($null -ne $u) { [int]$u } else { -1 }), [int]$used, $(if ($tot) { [int]$tot } else { -1 }), 'amd-smi' }
        } catch { }
    }
    try {
        $c = Get-Counter '\GPU Adapter Memory(*)\Dedicated Usage', '\GPU Engine(*engtype_3D)\Utilization Percentage' -ErrorAction Stop
        $mem = @($c.CounterSamples | Where-Object { $_.Path -like '*dedicated usage' })
        $eng = @($c.CounterSamples | Where-Object { $_.Path -like '*utilization percentage' })
        $used = ($mem | Measure-Object CookedValue -Maximum).Maximum
        $u = [math]::Min(100, ($eng | Measure-Object CookedValue -Sum).Sum)   # listed per process: the card's use is the sum
        return [int]$u, [int]($used / 1MB), -1, 'windows-counters'
    } catch { return -1, -1, -1, 'none' }
}
function Clear-OrphanBenchEtwSessions {
    # PresentMon runs under a named kernel ETW session (Bench_<Tag>, bench.ps1). If PresentMon is
    # killed or a probe pass crashes, that session stays in logman query -ets undrained and starves
    # later passes of DxgKrnl events (empty frames.csv). Stop every leaked Bench_* session.
    # Returns how many were stopped. Never throws: cleanup must not fail a bench.
    $stopped = 0
    if (-not (Get-Command logman -ErrorAction SilentlyContinue)) { return $stopped }
    $lines = @()
    try { $lines = @(& logman query -ets 2>$null) } catch { return $stopped }
    foreach ($line in $lines) {
        if ($line -match '^\s*(Bench_[A-Za-z0-9_\-\.]+)\s') {
            $name = $Matches[1]
            try {
                & logman stop $name -ets 2>$null | Out-Null
                Write-Host "  cleared orphan ETW session $name (logman stop exit $LASTEXITCODE; already-closed is fine)"
                $stopped++
            } catch { }
        }
    }
    return $stopped
}
$snap = { Get-ChildItem -LiteralPath $pkg -Recurse -Force -File | ForEach-Object { "$($_.FullName)|$($_.Length)|$($_.LastWriteTimeUtc.Ticks)" } | Sort-Object }
$before = & $snap
Get-Process $Proc -ErrorAction SilentlyContinue | Stop-Process -Force
# A crashed game can take a while to go (crash dump): wait until none is left, so this run never
# picks up the last one's process.
$gone = Get-Date
while ((Get-Process $Proc -ErrorAction SilentlyContinue) -and ((Get-Date) - $gone).TotalSeconds -lt 60) {
    Get-Process $Proc -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep -Milliseconds 500
}
Set-Item "Env:$DataEnv" $DataDir
$extra = @(foreach ($e in $ExtraEnv) { $k, $v = $e -split '=', 2; if ($k) { Set-Item "Env:$k" $v; $k } })
# The same again for launchers that clear their own variables first: launch_env.ps1 applies these last.
if ($ExtraEnv.Count) { $env:BENCH_ENV = $ExtraEnv -join ';'; $extra += 'BENCH_ENV' }
if ($Console) { $env:BENCH_CONSOLE = $Console; $extra += 'BENCH_CONSOLE' }
$launcher = Start-Process powershell -ArgumentList '-ExecutionPolicy', 'Bypass', '-File', $Play `
    -RedirectStandardOutput "$Out\$Tag.stdout.log" -RedirectStandardError "$Out\$Tag.stderr.log" -PassThru -WindowStyle Minimized
Remove-Item "Env:$DataEnv"
foreach ($k in $extra) { Remove-Item "Env:$k" -ErrorAction SilentlyContinue }
$pm = $null; $framesCsv = "$Out\$Tag.frames.csv"; Remove-Item $framesCsv -ErrorAction SilentlyContinue
$start = Get-Date; $p = $null
while (-not $p -and ((Get-Date) - $start).TotalSeconds -lt $StartTimeout) {
    # The game process itself (`<proc> run ... --execute`), not a short check the launcher starts first.
    $c = Get-CimInstance Win32_Process -Filter "Name='$Proc.exe'" | Where-Object { $_.CommandLine -match '\srun\s.*--execute|\splay\s' } | Select-Object -First 1
    if ($c) { $p = Get-Process -Id $c.ProcessId -ErrorAction SilentlyContinue }
    if (-not $p) { Start-Sleep -Milliseconds 500 }
}
if (-not $p) {
    # (12-09) close the launcher and anything it started, so a late game start can't run on into the next bench.
    if (-not $launcher.HasExited) { taskkill /PID $launcher.Id /T /F 2>&1 | Out-Null }
    Get-Process $Proc -ErrorAction SilentlyContinue | Stop-Process -Force
    Clear-OrphanBenchEtwSessions | Out-Null
    Write-Output "$Tag : $Proc never started"; exit 1
}
$null = $p.Handle
Write-Output "$Tag : pid $($p.Id)"
# The run code (Start-Bench.ps1 -Code) on top of the game window, so every screenshot carries it.
$ov = $null
if ($env:BENCH_RUN_CODE) {
    $ov = Start-Process powershell -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', "`"$PSScriptRoot\code_overlay.ps1`"", '-Code', $env:BENCH_RUN_CODE, '-GamePid', $p.Id -WindowStyle Hidden -PassThru
}
$rows = New-Object Collections.Generic.List[string]; $rows.Add('t,fps,draws')
$mrows = New-Object Collections.Generic.List[string]; $mrows.Add('t,game_ws_mb,game_private_mb,system_commit_mb,free_ram_mb')
$vrows = New-Object Collections.Generic.List[string]; $vrows.Add('t,used_mb,total_mb')
$grows = New-Object Collections.Generic.List[string]; $grows.Add('t,gpu_util_pct,vram_used_mb,vram_total_mb,source')
$world = $null; $nextEnter = $EnterAt; $presses = 0; $wDown = $false; $nextV = 0; $shotAt = 5; $shotN = 0
$crashed = $false; $reason = 'time'
try {
while ($true) {
    if ($p.HasExited) { $crashed = $true; $reason = "exited code $($p.ExitCode)"; break }
    $t = ((Get-Date) - $start).TotalSeconds
    $fps, $draws = Title $p
    if (-not $world) {
        if ($draws -ge 200) {
            $world = Get-Date; Write-Output ("{0} : in the world after {1:N0} s" -f $Tag, $t)
            # Frame times from here to the end of the measured time.
            if (Test-Path $PresentMon) {
                try {
                    $pm = Start-Process $PresentMon -ArgumentList '--process_id', $p.Id, '--timed', $Seconds, '--terminate_after_timed',
                        '--terminate_on_proc_exit', '--no_console_stats', '--output_file', "`"$framesCsv`"", '--session_name', "Bench_$Tag",
                        '--stop_existing_session' -WindowStyle Hidden -PassThru -RedirectStandardError "$Out\$Tag.presentmon.log"
                } catch { "  PresentMon did not start: $($_.Exception.Message)" }
            }
        }
        elseif ($t -ge $WorldTimeout) { $reason = 'never reached the world'; break }
        elseif ($presses -lt 200 -and $t -ge $nextEnter -and $draws -ge 0 -and $draws -lt 50) {
            if (Focus $p) { Key 0x0D $true; Start-Sleep -Milliseconds 150; Key 0x0D $false; $presses++ }
            $nextEnter = $t + 15
        }
    } else {
        $w = ((Get-Date) - $world).TotalSeconds; $lastW = $w
        if ($w -ge $Seconds) { break }
        $rows.Add(('{0},{1},{2}' -f [int]$w, $fps, $draws))
        if ($w -ge $nextV) { $gu, $u, $tot, $gsrc = Gpu; $vrows.Add("$([int]$w),$u,$tot"); $grows.Add("$([int]$w),$gu,$u,$tot,$gsrc"); $nextV += 5
            # RAM every 5 s: the game's working set and private (committed) memory, and the PC's total commit.
            try { $p.Refresh(); $os = Get-CimInstance Win32_OperatingSystem
                $mrows.Add("$([int]$w),$([int]($p.WorkingSet64 / 1MB)),$([int]($p.PrivateMemorySize64 / 1MB)),$([int](($os.TotalVirtualMemorySize - $os.FreeVirtualMemory) / 1KB)),$([int]($os.FreePhysicalMemory / 1KB))") } catch {} }
        if ($w -ge $shotAt -and $shotN -lt 60) { Shot $p ("s{0:D2}" -f ($shotN + 1)); $shotN++; $shotAt += $ShotEvery }
        # Prologue: Lucia starts out staring at the cell window, and only turns away with S. For the
        # first 150 s in the world (the intro cutscenes take part of it), S is held 3 s every 15 s,
        # so the camera swings round behind her; the walk cycle starts after that.
        if ($Tag -like 'prologue*' -and $w -lt 150) {
            if (-not $nextS) { $nextS = 0; $turnShot = 0 }
            if ($w -ge $nextS -and (Focus $p)) {
                Key 0x53 $true; Start-Sleep -Milliseconds 3000; Key 0x53 $false
                $turnShot++; Shot $p ("turn{0:D2}" -f $turnShot); $nextS += 15
            }
            Start-Sleep -Milliseconds 1000; continue
        }
        # Scripted input, a 30 s cycle: W held 0-20 s, a camera nudge (L) every 5 s, then 10 s still.
        $c = $w % 30
        if (Focus $p) {
            if ($c -lt 20 -and -not $wDown) { Key 0x57 $true; $wDown = $true }
            elseif ($c -ge 20 -and $wDown) { Key 0x57 $false; $wDown = $false }
            if ([int]$c % 5 -eq 0 -and $c - [math]::Floor($c) -lt 0.5) { Key 0x4C $true; Start-Sleep -Milliseconds 250; Key 0x4C $false }
        }
    }
    Start-Sleep -Milliseconds 1000
}
} finally {
    if ($pm) { try { if (-not $pm.HasExited) { if (-not $pm.WaitForExit(5000)) { Stop-Process -Id $pm.Id -Force -ErrorAction SilentlyContinue } } } catch { } }
    Clear-OrphanBenchEtwSessions | Out-Null
}
if ($wDown) { Key 0x57 $false }
if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force; [void]$p.WaitForExit(15000) }
if (-not $launcher.HasExited) { Stop-Process -Id $launcher.Id -Force -ErrorAction SilentlyContinue }
if ($ov -and -not $ov.HasExited) { Stop-Process -Id $ov.Id -Force -ErrorAction SilentlyContinue }
if ($pm) { if (-not $pm.WaitForExit(15000)) { Stop-Process -Id $pm.Id -Force -ErrorAction SilentlyContinue } }
Clear-OrphanBenchEtwSessions | Out-Null
$rows | Set-Content "$Out\$Tag.csv" -Encoding ascii
$vrows | Set-Content "$Out\$Tag.vram.csv" -Encoding ascii
$grows | Set-Content "$Out\$Tag.gpu.csv" -Encoding ascii
# Summary over the world seconds with a reading of 1,000+ draws (loading screens left out).
$scene = @($rows | Select-Object -Skip 1 | ForEach-Object { $a = $_ -split ','; [pscustomobject]@{ f = [double]$a[1]; d = [double]$a[2] } } |
    Where-Object { $_.f -ge 0 -and $_.d -ge 1000 })
$f = @($scene | ForEach-Object { $_.f }); $d = @($scene | ForEach-Object { $_.d })
$sum = [ordered]@{ tag = $Tag; run_code = $env:BENCH_RUN_CODE; started = $start.ToString('s'); reached_world = [bool]$world; crashed = $crashed; end = $reason; samples = $f.Count }
$sum.world_seconds = if ($world) { [int][math]::Min($Seconds, [math]::Ceiling($lastW)) } else { 0 }   # time in the world until the end or a crash
# Freezes: 5+ seconds in a row under 1 fps.
$freezes = 0; $run = 0
foreach ($x in $f) { if ($x -lt 1) { $run++ } else { if ($run -ge 5) { $freezes++ }; $run = 0 } }
if ($run -ge 5) { $freezes++ }
$sum.freezes = $freezes
if ($f.Count -gt 0) {
    $sorted = $f | Sort-Object
    $median = $sorted[[int][math]::Floor(($sorted.Count - 1) / 2)]
    $n1 = [math]::Max(1, [int][math]::Ceiling($sorted.Count * 0.01))
    $drops = 0; $inDrop = $false
    foreach ($x in $f) { if ($x -lt 0.5 * $median) { if (-not $inDrop) { $drops++; $inDrop = $true } } else { $inDrop = $false } }
    $sum.avg_fps = [math]::Round(($f | Measure-Object -Average).Average, 1)
    $sum.median_fps = $median
    $sum.low1_fps = [math]::Round(($sorted | Select-Object -First $n1 | Measure-Object -Average).Average, 1)
    $sum.min_fps = $sorted[0]; $sum.max_fps = $sorted[-1]; $sum.drops = $drops
    $sum.avg_draws = [math]::Round(($d | Measure-Object -Average).Average, 0)
}
$v = @($vrows | Select-Object -Skip 1 | ForEach-Object { [int](($_ -split ',')[1]) } | Where-Object { $_ -ge 0 })
if ($v.Count) { $sum.vram_peak_mb = ($v | Measure-Object -Maximum).Maximum; $sum.vram_total_mb = [int](($vrows[1] -split ',')[2]) }
$mrows | Set-Content "$Out\$Tag.mem.csv" -Encoding ascii
$m = @($mrows | Select-Object -Skip 1 | ForEach-Object { $a = $_ -split ','; [pscustomobject]@{ ws = [int]$a[1]; pr = [int]$a[2]; cm = [int]$a[3]; fr = [int]$a[4] } })
if ($m.Count) {
    $sum.ram_ws_peak_mb = ($m | Measure-Object ws -Maximum).Maximum; $sum.ram_ws_avg_mb = [int]($m | Measure-Object ws -Average).Average
    $sum.ram_private_peak_mb = ($m | Measure-Object pr -Maximum).Maximum
    $sum.system_commit_peak_mb = ($m | Measure-Object cm -Maximum).Maximum; $sum.free_ram_min_mb = ($m | Measure-Object fr -Minimum).Minimum
}
if ($v.Count) { $sum.vram_avg_mb = [int]($v | Measure-Object -Average).Average }
$g = @($grows | Select-Object -Skip 1 | ForEach-Object { $a = $_ -split ','; [pscustomobject]@{ u = [int]$a[1]; s = $a[4] } })
$gu = @($g | Where-Object { $_.u -ge 0 } | ForEach-Object { $_.u })
if ($gu.Count) { $sum.gpu_util_avg_pct = [int]($gu | Measure-Object -Average).Average; $sum.gpu_util_peak_pct = ($gu | Measure-Object -Maximum).Maximum }
$sum.gpu_metric_source = if ($g.Count) { ($g | Group-Object s | Sort-Object Count -Descending | Select-Object -First 1).Name } else { $null }
# Frame times (PresentMon): every present the game made in the world.
$sum.ray_tracing = $RayTracing
$sum.console = if ($Console) { $Console } else { 'as the launcher sets it' }
$ftCol = $null; $ft = @()
if (Test-Path $framesCsv) {
    $rowsFt = @(Import-Csv $framesCsv)
    if ($rowsFt.Count) { $ftCol = @('FrameTime', 'MsBetweenPresents', 'msBetweenPresents') | Where-Object { $rowsFt[0].PSObject.Properties.Name -contains $_ } | Select-Object -First 1 }
    if ($ftCol) {
        $inv = [Globalization.CultureInfo]::InvariantCulture
        $ft = @($rowsFt | ForEach-Object { $x = 0.0; if ([double]::TryParse($_.$ftCol, [Globalization.NumberStyles]::Float, $inv, [ref]$x) -and $x -gt 0) { $x } })
    }
}
if ($ft.Count -ge 2) {
    $s = @($ft | Sort-Object)
    $at = { param($q) $s[[int][math]::Min($s.Count - 1, [math]::Floor($q * ($s.Count - 1)))] }
    $sum.frame_time_source = "presentmon ($ftCol)"
    $sum.total_frames = $ft.Count
    $sum.median_ms = [math]::Round((& $at 0.5), 1); $sum.p90_ms = [math]::Round((& $at 0.9), 1)
    $sum.p95_ms = [math]::Round((& $at 0.95), 1); $sum.p99_ms = [math]::Round((& $at 0.99), 1)
    $sum.over50_ms = @($ft | Where-Object { $_ -gt 50 }).Count; $sum.over100_ms = @($ft | Where-Object { $_ -gt 100 }).Count
    $sum.longest_ms = [math]::Round($s[-1], 1)
    $sum.frametime_avg_fps = [math]::Round(1000 / ($ft | Measure-Object -Average).Average, 1)
} else {
    $why = if (-not (Test-Path $PresentMon)) { 'PresentMon not found' }
        elseif (-not (Test-Path $framesCsv)) {
            # What PresentMon itself said (12 Dec: a tester's run lost 2 million events and was told it needed admin).
            $pmSaid = @(Get-Content "$Out\$Tag.presentmon.log" -ErrorAction SilentlyContinue | Where-Object { $_.Trim() } | Select-Object -First 2) -join ' / '
            $id = [Security.Principal.WindowsIdentity]::GetCurrent()
            $rights = ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or
                [bool]($id.Groups | Where-Object { $_.Value -eq 'S-1-5-32-559' })
            if ($pmSaid) { "PresentMon wrote nothing; it reported: $($pmSaid.Trim())" }
            elseif (-not $rights) { 'PresentMon wrote nothing (needs an administrator or a member of Performance Log Users)' }
            else { 'PresentMon wrote nothing and gave no reason' }
        }
        else { 'no frames in the log' }
    $sum.frame_time_source = "none: $why"
}
$after = & $snap
$sum.package_changes = @(Compare-Object $before $after).Count
$sum | ConvertTo-Json | Set-Content "$Out\$Tag.json" -Encoding ascii
$sum | ConvertTo-Json
