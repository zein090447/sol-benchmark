# actiVIty bench kit settings. "1 - Setup.cmd" fills these in for you: you don't need to edit this file.
$Kit = $PSScriptRoot

# Your own game copy's game_scarlett_master.exe. The game folder is only read, never changed.
$GameExe = ''

# The folder for the builds, their runtime files and caches (about 25 GB). Empty = <drive>:\activity-bench-work.
$BuildsDir = ''

# PresentMon (frame times). Empty = the bundled tools\PresentMon.exe (Intel PresentMon 2.6.1).
# An explicit path here is used only if it passes the Intel Project check below; NVIDIA FrameView's PresentMon 1.9
# is rejected (it silently writes a 0-byte capture). Leave empty unless you know you need a different Intel build.
$BenchPresentMon = ''

# A -PresentMonPath passed to Start-Bench.ps1 arrives through the environment and is validated below like any override.
if (-not $BenchPresentMon -and $env:BENCH_PRESENTMON) { $BenchPresentMon = $env:BENCH_PRESENTMON }

if (-not $BuildsDir) { $BuildsDir = Join-Path ([IO.Path]::GetPathRoot($Kit)) 'activity-bench-work' }

# Intel PresentMon 2.6.1: the exact build Setup downloads and the one the actiVIty runs used.
$BenchPresentMonSha = '809C339627136CB618B1C702A330045614D90BED42A9A4C74F0D817D8142845A'

# Checks a PresentMon binary. Primary gate: SHA256 equals the known Intel 2.6.1 hash. Otherwise the --help banner
# (first line on stderr) must read 'PresentMon 2.x'; NVIDIA FrameView's PresentMon_x64.exe 1.9 answers with a blank
# version (first line 'Capture Target Options:') and is rejected. Returns { Ok, Reason, Version, Sha }.
function Test-IntelPresentMon {
    param([string]$Path)
    if (-not $Path -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        return [pscustomobject]@{ Ok = $false; Reason = "not found: '$Path'"; Version = ''; Sha = '' }
    }
    $sha = ''
    try { $sha = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash } catch { $sha = '' }
    if ($sha -eq $BenchPresentMonSha) {
        return [pscustomobject]@{ Ok = $true; Reason = 'SHA256 matches Intel PresentMon 2.6.1'; Version = '2.6.1'; Sha = $sha }
    }
    # Not the known hash: accept any genuine Intel PresentMon 2.x by its banner, and reject FrameView 1.9.
    $banner = ''
    try {
        $eo = [IO.Path]::Combine($env:TEMP, "pmhelp_$([guid]::NewGuid().ToString('N')).err")
        $so = [IO.Path]::Combine($env:TEMP, "pmhelp_$([guid]::NewGuid().ToString('N')).out")
        Start-Process -FilePath $Path -ArgumentList '--help' -NoNewWindow -Wait -RedirectStandardOutput $so -RedirectStandardError $eo | Out-Null
        $banner = @(Get-Content -LiteralPath $eo -ErrorAction SilentlyContinue | Where-Object { $_.Trim() } | Select-Object -First 1) -join ''
        if (-not $banner) { $banner = @(Get-Content -LiteralPath $so -ErrorAction SilentlyContinue | Where-Object { $_.Trim() } | Select-Object -First 1) -join '' }
        Remove-Item -LiteralPath $eo, $so -Force -ErrorAction SilentlyContinue
    } catch { $banner = '' }
    if ($banner -match '^PresentMon\s+2\.') {
        return [pscustomobject]@{ Ok = $true; Reason = "help banner '$banner'"; Version = $banner; Sha = $sha }
    }
    if ($Path -match 'FrameView' -or $banner -match 'PresentMon_x64') {
        return [pscustomobject]@{ Ok = $false; Reason = "NVIDIA FrameView PresentMon 1.9 is unsupported (help banner '$banner'): its capture exits 0 bytes. Use Intel PresentMon 2.6.1."; Version = '1.9'; Sha = $sha }
    }
    return [pscustomobject]@{ Ok = $false; Reason = "not Intel PresentMon 2.x (help banner '$banner')"; Version = ''; Sha = $sha }
}
function Assert-PresentMon {
    param([string]$Path)
    $t = Test-IntelPresentMon -Path $Path
    if (-not $t.Ok) {
        throw ("PresentMon check failed: $($t.Reason) Expected the bundled Intel PresentMon 2.6.1 at '$Path' " +
            "(SHA256 809C339627136CB618B1C702A330045614D90BED42A9A4C74F0D817D8142845A). " +
            "Run '1 - Setup.cmd' to fetch it, or copy Intel PresentMon 2.6.1 to that path.")
    }
    $t
}

# PresentMon path: tools\PresentMon.exe under the kit, unless an explicit override is set AND passes the check.
if ($BenchPresentMon) {
    $t = Test-IntelPresentMon -Path $BenchPresentMon
    if (-not $t.Ok) {
        throw ("`$BenchPresentMon is set to '$BenchPresentMon' but it is not Intel PresentMon 2.x ($($t.Reason)). " +
            "Clear it in config.ps1 to use the bundled tools\PresentMon.exe, or point it at Intel PresentMon 2.6.1 " +
            "(SHA256 809C339627136CB618B1C702A330045614D90BED42A9A4C74F0D817D8142845A).")
    }
} else {
    $BenchPresentMon = Join-Path $Kit 'tools\PresentMon.exe'
}
# Shared runtime files the larp-family launchers use (Setup fills it).
$Runtimes = Join-Path $BuildsDir 'runtimes'
