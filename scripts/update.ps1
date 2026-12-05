# Downloads a newer Confab release ZIP, verifies it, extracts it and runs its setup.ps1 -Agents none
# so the installation updates atomically in place and Confab restarts on the new version.
# Started detached from a temp copy by src/pc/resident.cjs when the user clicks "Restart to update".
param(
    [Parameter(Mandatory)][string]$DownloadUrl,
    [Parameter(Mandatory)][string]$Version,
    [string]$ReleasesPrefix = '',
    [string]$Sha256 = '',
    [long]$Size = 0,
    [int]$CallerPid = 0,
    [switch]$SelfCleanup
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# Started from PowerShell 7 (a PowerShell 7 window, or GitHub Actions), Windows PowerShell inherits PowerShell 7's
# module folders and then cannot load commands such as Get-FileHash. Put Windows PowerShell's own module folder first
# and drop PowerShell 7's folders. setup.ps1, which this script runs, inherits the cleaned list.
if ($PSVersionTable.PSEdition -ne 'Core') {
    $ownModules = Join-Path $PSHOME 'Modules'
    $moduleDirs = @($env:PSModulePath -split ';' | Where-Object {
        $_ -and $_.TrimEnd('\') -ne $ownModules -and $_ -notmatch '(^|\\)PowerShell(\\|$)'
    })
    $env:PSModulePath = (@($ownModules) + $moduleDirs) -join ';'
}

$log = Join-Path $env:TEMP 'confab-update.log'
try { Start-Transcript -LiteralPath $log -Force | Out-Null } catch { }

$base = Join-Path $env:LOCALAPPDATA 'Confab'
$work = Join-Path $env:TEMP ('confab-update-' + $PID)
$extract = Join-Path $work 'extract'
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
    # The caller (resident.cjs) passes the releases root of the repository named in package.json.
    if ($ReleasesPrefix -cnotmatch '^https://github\.com/[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9._-]+/releases/$') { throw "Refused update without a valid GitHub Releases prefix: $ReleasesPrefix" }
    $allowedPrefix = $ReleasesPrefix
    $isLocalTest = ($env:CONFAB_ALLOW_LOCAL_UPDATE -eq '1') -and $DownloadUrl.StartsWith('http://127.0.0.1:')
    if (-not ($DownloadUrl.StartsWith($allowedPrefix) -or $isLocalTest) -or $DownloadUrl -match '[\s"''<>]') {
        throw "Refused download URL outside GitHub Releases: $DownloadUrl"
    }
    # The archive is installed only if it matches the release's SHA-256, so an update without one is refused
    # before anything is downloaded.
    if ($Sha256 -notmatch '^[a-fA-F0-9]{64}$') { throw 'Refused update without a valid SHA-256 to verify the download.' }

    $system32 = Join-Path $env:SystemRoot 'System32'
    $curl = Join-Path $system32 'curl.exe'
    $tar = Join-Path $system32 'tar.exe'
    $ps = Join-Path $system32 'WindowsPowerShell\v1.0\powershell.exe'

    New-Item -ItemType Directory -Path $work -Force | Out-Null
    $zip = Join-Path $work ("Confab-v$Version.zip")
    $part = $zip + '.part'
    Remove-Item -LiteralPath $part, $extract -Recurse -Force -ErrorAction SilentlyContinue

    Write-Host ("Downloading Confab v$Version from $DownloadUrl ...")
    & $curl -L --fail --retry 3 --connect-timeout 15 --max-time 300 -sS -o $part $DownloadUrl
    if ($LASTEXITCODE -ne 0) { throw "Download failed (curl exit $LASTEXITCODE)." }

    $actualSize = (Get-Item -LiteralPath $part).Length
    if ($Size -gt 0 -and $actualSize -ne $Size) {
        throw "Downloaded archive size mismatch (got $actualSize bytes, expected $Size)."
    }
    $actualHash = (Get-FileHash -LiteralPath $part -Algorithm SHA256).Hash.ToLower()
    if ($actualHash -ne $Sha256.ToLower()) {
        throw "Downloaded archive SHA-256 mismatch (got $actualHash, expected $($Sha256.ToLower()))."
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
            } catch { Write-Host ("Could not restart the previous Confab: " + $_.Exception.Message) }
        }
    }
    Show-Failure $reason
    $exitCode = 1
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    try { Stop-Transcript | Out-Null } catch { }
    if ($SelfCleanup -and $PSCommandPath -and $PSCommandPath.StartsWith($env:TEMP, [StringComparison]::OrdinalIgnoreCase)) {
        Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
    }
}
exit $exitCode
