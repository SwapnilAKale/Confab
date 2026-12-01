# Downloads a newer Confab release ZIP, verifies it, extracts it and runs its setup.ps1 -Agents none
# so the installation updates atomically in place and Confab restarts on the new version.
# Started detached from a temp copy by src/pc/resident.cjs when the user clicks "Restart to update".
param(
    [Parameter(Mandatory)][string]$DownloadUrl,
    [Parameter(Mandatory)][string]$Version,
    [string]$Sha256 = '',
    [long]$Size = 0,
    [int]$CallerPid = 0,
    [switch]$SelfCleanup
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$log = Join-Path $env:TEMP 'confab-update.log'
try { Start-Transcript -LiteralPath $log -Force | Out-Null } catch { }

$base = Join-Path $env:LOCALAPPDATA 'Confab'
$downloads = Join-Path $base 'downloads'
$staging = Join-Path $base 'staging'
$extract = Join-Path $staging ('update-' + $PID)
$zip = $null
$part = $null
$stoppedCaller = $false
$exitCode = 1

function Test-ResidentAlive {
    $ep = Join-Path $base 'resident\endpoint.json'
    if (Test-Path -LiteralPath $ep) {
        try {
            $running = Get-Content -LiteralPath $ep -Raw | ConvertFrom-Json
            $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$running.pid) -ErrorAction SilentlyContinue
            if ($p -and $p.CommandLine -like '*resident.cjs*') { return $true }
        } catch { }
    }
    return $false
}

function Show-Failure([string]$reason) {
    if ($env:CONFAB_UPDATE_NO_UI -eq '1') { return }
    try {
        Add-Type -AssemblyName System.Windows.Forms
        [void][System.Windows.Forms.MessageBox]::Show(
            "Confab could not update to v$Version.`r`n`r`n$reason`r`n`r`nLog: $log",
            'Confab Update',
            'OK',
            'Warning'
        )
    } catch { }
}

try {
    if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "Invalid release version: $Version" }
    $allowedPrefix = 'https://github.com/SwapnilAKale/Confab/releases/'
    $isLocalTest = ($env:CONFAB_ALLOW_LOCAL_UPDATE -eq '1') -and $DownloadUrl.StartsWith('http://127.0.0.1:')
    if (-not ($DownloadUrl.StartsWith($allowedPrefix) -or $isLocalTest) -or $DownloadUrl -match '[\s"''<>]') {
        throw "Refused download URL outside GitHub Releases: $DownloadUrl"
    }

    $system32 = Join-Path $env:SystemRoot 'System32'
    $curl = Join-Path $system32 'curl.exe'
    $tar = Join-Path $system32 'tar.exe'
    $ps = Join-Path $system32 'WindowsPowerShell\v1.0\powershell.exe'

    New-Item -ItemType Directory -Path $downloads, $staging -Force | Out-Null
    $zip = Join-Path $downloads ("Confab-v$Version.zip")
    $part = $zip + '.part'
    Remove-Item -LiteralPath $part, $extract -Recurse -Force -ErrorAction SilentlyContinue

    Write-Host ("Downloading Confab v$Version from $DownloadUrl ...")
    & $curl -L --fail --retry 3 --connect-timeout 15 --max-time 300 -sS -o $part $DownloadUrl
    if ($LASTEXITCODE -ne 0) { throw "Download failed (curl exit $LASTEXITCODE)." }

    $actualSize = (Get-Item -LiteralPath $part).Length
    if ($Size -gt 0 -and $actualSize -ne $Size) {
        throw "Downloaded archive size mismatch (got $actualSize bytes, expected $Size)."
    }
    if ($Sha256) {
        if ($Sha256 -notmatch '^[a-fA-F0-9]{64}$') { throw 'Invalid expected SHA-256.' }
        $actualHash = (Get-FileHash -LiteralPath $part -Algorithm SHA256).Hash.ToLower()
        if ($actualHash -ne $Sha256.ToLower()) {
            throw "Downloaded archive SHA-256 mismatch (got $actualHash, expected $($Sha256.ToLower()))."
        }
    }

    Move-Item -LiteralPath $part -Destination $zip -Force
    New-Item -ItemType Directory -Path $extract -Force | Out-Null
    & $tar -xf $zip -C $extract
    if ($LASTEXITCODE -ne 0) { throw "Could not extract update archive (tar exit $LASTEXITCODE)." }

    # Locate the extracted root (archive root, or one nested folder).
    $sourceRoot = $extract
    if (-not (Test-Path -LiteralPath (Join-Path $sourceRoot 'scripts\setup.ps1'))) {
        $dirs = @(Get-ChildItem -LiteralPath $extract -Directory)
        if ($dirs.Count -eq 1 -and (Test-Path -LiteralPath (Join-Path $dirs[0].FullName 'scripts\setup.ps1'))) {
            $sourceRoot = $dirs[0].FullName
        }
    }
    $setupScript = Join-Path $sourceRoot 'scripts\setup.ps1'
    if (-not (Test-Path -LiteralPath $setupScript) -or -not (Test-Path -LiteralPath (Join-Path $sourceRoot 'assets\live-models.json'))) {
        throw 'Downloaded archive is not a complete Confab release.'
    }

    # Download and verification succeeded. Stop the calling resident if it is still running so setup.ps1 can swap files cleanly.
    if ($CallerPid -gt 0) {
        try {
            $caller = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $CallerPid) -ErrorAction SilentlyContinue
            if ($caller -and $caller.CommandLine -like '*resident.cjs*') {
                Write-Host "Stopping running Confab (PID $CallerPid)..."
                Stop-Process -Id $CallerPid -Force -ErrorAction SilentlyContinue
                $stoppedCaller = $true
                Start-Sleep -Milliseconds 600
            }
        } catch { }
    }

    # Run the release's own setup.ps1 non-interactively; it handles locking, atomic staging, rollback and restarting Confab.
    $prevLauncher = $env:CONFAB_LAUNCHER
    $env:CONFAB_LAUNCHER = '1'
    try {
        & $ps -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $setupScript -Agents none
        $setupExit = $LASTEXITCODE
    } finally {
        $env:CONFAB_LAUNCHER = $prevLauncher
    }
    if ($setupExit -ne 0) { throw "Setup exited with code $setupExit." }

    Write-Host "Confab updated to v$Version."
    $exitCode = 0
} catch {
    $reason = $_.Exception.Message
    Write-Host ("Update failed: " + $reason)
    # If Confab was already stopped before the failure, restart the previous copy so dictation comes back.
    if ($stoppedCaller -or -not (Test-ResidentAlive)) {
        $starter = Join-Path $base 'resident\start-resident.ps1'
        if (Test-Path -LiteralPath $starter) {
            try {
                $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
                Start-Process -FilePath $ps -ArgumentList @('-NoLogo','-NoProfile','-NonInteractive','-WindowStyle','Hidden','-ExecutionPolicy','Bypass','-File',$starter) -WindowStyle Hidden | Out-Null
            } catch { }
        }
    }
    Show-Failure $reason
    $exitCode = 1
} finally {
    if ($part) { Remove-Item -LiteralPath $part -Force -ErrorAction SilentlyContinue }
    if ($zip) { Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $extract -Recurse -Force -ErrorAction SilentlyContinue
    try { Stop-Transcript | Out-Null } catch { }
    if ($SelfCleanup -and $PSCommandPath -and $PSCommandPath.StartsWith($env:TEMP, [StringComparison]::OrdinalIgnoreCase)) {
        Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
    }
}
exit $exitCode
