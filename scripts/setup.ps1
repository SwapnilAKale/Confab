# Confab setup for the current Windows user. Run it with setup.cmd (no administrator rights, no settings changed).
# Installs into %LOCALAPPDATA%\Confab: the app, its own Node.js runtime, the speech models (checked against
# assets\live-models.json), login startup and a Start menu entry. Safe to run again: it repairs or updates in place.
#   -Agents ask|all|none|<id,id>   which detected agents to connect at the end (default: ask for each)
param([string]$Agents = 'ask')
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# setup.cmd run from a PowerShell 7 window starts Windows PowerShell with PowerShell 7's module folders, and then
# commands such as Get-FileHash cannot be loaded. Put Windows PowerShell's own module folder first and drop
# PowerShell 7's folders.
if ($PSVersionTable.PSEdition -ne 'Core') {
    $ownModules = Join-Path $PSHOME 'Modules'
    $moduleDirs = @($env:PSModulePath -split ';' | Where-Object {
        $_ -and $_.TrimEnd('\') -ne $ownModules -and $_ -notmatch '(^|\\)PowerShell(\\|$)'
    })
    $env:PSModulePath = (@($ownModules) + $moduleDirs) -join ';'
}
$source = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$base = Join-Path $env:LOCALAPPDATA 'Confab'
$app = Join-Path $base 'app'
$runtime = Join-Path $base 'runtime\node'
$downloads = Join-Path $base 'downloads'
$profileDir = Join-Path $base 'resident'
$node = Join-Path $runtime 'node.exe'
$system32 = Join-Path $env:SystemRoot 'System32'

# Started by double-clicking setup.cmd, the window closes the moment setup ends, taking any error with it. Such a
# window has only cmd.exe and this PowerShell attached; one someone typed into also has their own shell. The window
# Restart-OutsideSandbox opens already pauses (it sets CONFAB_LAUNCHER).
function Test-OwnWindow {
    if ($env:CONFAB_LAUNCHER) { return $false }
    try {
        Add-Type -Namespace Confab -Name ConsoleWindow -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint GetConsoleProcessList(uint[] list, uint count);'
        $count = [Confab.ConsoleWindow]::GetConsoleProcessList((New-Object UInt32[] 16), 16)
        return ($count -ge 1 -and $count -le 2)
    } catch { return $false }
}
$ownWindow = Test-OwnWindow
function Close-Setup([int]$Code) {
    if ($ownWindow) { Write-Host ''; Read-Host 'Press Enter to close this window' | Out-Null }
    exit $Code
}

function Step($text) { Write-Host ''; Write-Host $text -ForegroundColor Cyan }
function Ok($text) { Write-Host ('  OK  ' + $text) -ForegroundColor Green }
function Info($text) { Write-Host ('      ' + $text) }
# Every change is staged and swapped in whole, so a stop leaves each part either as it was or fully updated. Until setup
# finishes, the installation is marked 'installing' and Confab does not start half-updated.
$script:changing = $false
function Fail($text) {
    Write-Host ''; Write-Host ('Setup stopped: ' + $text) -ForegroundColor Red
    if ($script:changing) {
        Write-Host 'Run setup again to continue where it stopped.'
        Write-Host ('To remove what it installed so far, run ' + (Join-Path $source 'uninstall.cmd')) -ForegroundColor Yellow
    }
    else { Write-Host 'Nothing was changed. Fix the problem above and run setup again.' }
    Write-Host ('Log: ' + (Join-Path $env:TEMP 'confab-setup.log'))
    Close-Setup 1
}
# Any error not handled below still ends with a message (and in the log), not a vanished window.
trap { Fail ('unexpected error: ' + $_.Exception.Message + ' (' + [IO.Path]::GetFileName($_.InvocationInfo.ScriptName) + ' line ' + $_.InvocationInfo.ScriptLineNumber + ')') }

. (Join-Path $PSScriptRoot 'windows-shell.ps1')
# Installed from inside a packaged app's terminal, Confab would land in that app's private AppData.
$sandbox = Get-AppDataRedirect
if ($sandbox) {
    $passOn = @(); if ($Agents -ne 'ask') { $passOn = @('-Agents', $Agents) }
    Restart-OutsideSandbox -Script $PSCommandPath -Arguments $passOn -App $sandbox
    Write-Host ('A log of that run is written to ' + (Join-Path $env:TEMP 'confab-setup.log') + '.')
    Close-Setup 3
}
Remove-StaleLaunchers
if (-not (Enter-SetupLock)) { Write-Host 'Confab setup or uninstall is already running in another window. Let it finish, then run setup again if needed.' -ForegroundColor Yellow; Close-Setup 4 }
try { Start-Transcript -LiteralPath (Join-Path $env:TEMP 'confab-setup.log') -Force | Out-Null } catch { }

$staging = Join-Path $base 'staging'

Write-Host 'Confab setup' -ForegroundColor White
Write-Host ('Installing for ' + $env:USERNAME + ' into ' + $base)

# --- 1. Prerequisites ---------------------------------------------------------------------------------------------
Step '1/6  Checking this PC'
$problems = @()
if (-not [Environment]::Is64BitOperatingSystem) { $problems += 'Confab needs 64-bit Windows 10 or 11.' }
$build = [Environment]::OSVersion.Version.Build
if ([Environment]::OSVersion.Version.Major -lt 10 -or $build -lt 17763) { $problems += ('Confab needs Windows 10 version 1809 or later (this PC: build ' + $build + ').') }
else { Ok ('Windows build ' + $build + ', 64-bit') }
foreach ($tool in @('tar.exe', 'curl.exe', 'robocopy.exe', 'reg.exe')) { if (-not (Test-Path -LiteralPath (Join-Path $system32 $tool))) { $problems += ('Windows is missing ' + $tool + ' (normally in ' + $system32 + ').') } }
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($admin) { $problems += 'This window is running as administrator. Open a normal PowerShell window (not "Run as administrator") and run setup there, so Confab is installed for your own account.' }
else { Ok 'Running as a standard user (no administrator rights needed)' }
$drive = (Get-Item -LiteralPath $env:LOCALAPPDATA).PSDrive
$freeGb = [math]::Round($drive.Free / 1GB, 1)
$needGb = 3.0
if (Test-Path -LiteralPath (Join-Path $app 'assets\models')) { $needGb = 0.5 }
if ($drive.Free / 1GB -lt $needGb) { $problems += ('Not enough free disk space on ' + $drive.Name + ': ' + $freeGb + ' GB free, about ' + $needGb + ' GB needed.') }
else { Ok ('Disk space: ' + $freeGb + ' GB free on ' + $drive.Name + ':') }
if (-not (Test-Path -LiteralPath (Join-Path $source 'assets\live-models.json'))) { $problems += ('This folder is not a complete copy of Confab: ' + $source) }
$mics = @(Get-CimInstance Win32_PnPEntity -Filter "PNPClass='AudioEndpoint'" -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'Microphone|Mic|Headset|Input|Array' })
if ($mics.Count) { Ok ('Microphone: ' + $mics[0].Name) } else { Info 'No microphone found. Setup continues; plug one in before dictating.' }
if ($problems.Count) { foreach ($p in $problems) { Write-Host ('  X   ' + $p) -ForegroundColor Red }; Fail 'this PC is missing what Confab needs (listed above).' }

New-Item -ItemType Directory -Path $base -Force | Out-Null
Remove-InterruptedLeftovers $base
Set-InstallState $base 'installing'; $script:changing = $true

# The uninstaller and its Settings > Apps entry come first, before anything else is changed: any installation, finished
# or not, can then be removed from Settings > Apps. The uninstaller lives in its own folder, which it deletes last, so
# an uninstall that stops halfway can also be finished from there.
$uninstaller = Join-Path $base 'uninstaller'
$newUninstaller = Join-Path $staging 'uninstaller'
Remove-Item -LiteralPath $newUninstaller -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path $newUninstaller -Force | Out-Null
foreach ($file in @('uninstall.ps1', 'windows-shell.ps1')) { Copy-Item -LiteralPath (Join-Path $source ('scripts\' + $file)) -Destination $newUninstaller -Force }
# The icon sits with the uninstaller, so Settings > Apps and the uninstall windows keep it until the very end.
Copy-Item -LiteralPath (Join-Path $source 'assets\app.ico') -Destination $newUninstaller -Force
try { Install-Staged @(@{ Staged = $newUninstaller; Target = $uninstaller }) } catch { Fail ('could not put the uninstaller in place: ' + $_.Exception.Message) }
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Confab'
New-Item -Path $uninstallKey -Force | Out-Null
$version = (Get-Content -LiteralPath (Join-Path $source 'package.json') -Raw | ConvertFrom-Json).version
$uninstallCmd = '"' + (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') + '" -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + (Join-Path $uninstaller 'uninstall.ps1') + '" -Gui'
foreach ($pair in @(@('DisplayName', 'Confab'), @('DisplayVersion', $version), @('Publisher', 'Confab'), @('InstallLocation', $base), @('UninstallString', $uninstallCmd), @('DisplayIcon', (Join-Path $uninstaller 'app.ico')))) {
    New-ItemProperty -LiteralPath $uninstallKey -Name $pair[0] -Value $pair[1] -PropertyType String -Force | Out-Null
}
foreach ($flag in @('NoModify', 'NoRepair')) { New-ItemProperty -LiteralPath $uninstallKey -Name $flag -Value 1 -PropertyType DWord -Force | Out-Null }

# Stop a running Confab first, so its files can be updated.
$endpointFile = Join-Path $profileDir 'endpoint.json'
if (Test-Path -LiteralPath $endpointFile) {
    try {
        $running = Get-Content -LiteralPath $endpointFile -Raw | ConvertFrom-Json
        $process = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$running.pid) -ErrorAction SilentlyContinue
        if ($process -and $process.CommandLine -like '*resident.cjs*') { Info 'Stopping the running Confab while it is updated...'; Stop-Process -Id $process.ProcessId -Force; Start-Sleep -Milliseconds 800 }
    } catch { }
}

# --- 2. Node.js runtime -------------------------------------------------------------------------------------------
Step '2/6  Node.js runtime (official build, used only by Confab)'
$pin = (Get-Content -LiteralPath (Join-Path $source 'assets\runtime.json') -Raw | ConvertFrom-Json).node
function Test-Runtime {
    if (-not (Test-Path -LiteralPath $node)) { return $false }
    $signature = Get-AuthenticodeSignature -LiteralPath $node
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch [regex]::Escape($pin.signer)) { return $false }
    try { $version = & $node -v 2>$null } catch { return $false }
    return ($version -eq ('v' + $pin.version))
}
if (Test-Runtime) { Ok ('Node.js ' + $pin.version + ' already installed') }
else {
    New-Item -ItemType Directory -Path $downloads -Force | Out-Null
    $zip = Join-Path $downloads ([IO.Path]::GetFileName($pin.url))
    $have = 0; if (Test-Path -LiteralPath $zip) { $have = (Get-Item -LiteralPath $zip).Length }
    if ($have -gt $pin.size) { Remove-Item -LiteralPath $zip -Force; $have = 0 }
    if ($have -lt $pin.size) {
        Info ('Downloading ' + $pin.url)
        # curl.exe ships with Windows. -C - resumes an interrupted download.
        & (Join-Path $system32 'curl.exe') -L --fail --retry 3 -C - --progress-bar -o $zip $pin.url
        if ($LASTEXITCODE -ne 0) { Fail ('could not download Node.js (curl exit ' + $LASTEXITCODE + '). Check the internet connection.') }
    }
    $hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLower()
    if ($hash -ne $pin.sha256) { Remove-Item -LiteralPath $zip -Force; Fail ('the Node.js download did not match its SHA-256 checksum (got ' + $hash + '). It was deleted; run setup again.') }
    Ok 'Download matches the SHA-256 in assets\runtime.json'
    # Unpacked and checked beside the installation; the runtime in use is replaced only by a working one.
    $unpacked = Join-Path $staging 'node'
    Remove-Item -LiteralPath $unpacked -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Path $unpacked -Force | Out-Null
    & (Join-Path $system32 'tar.exe') -xf $zip -C $unpacked
    if ($LASTEXITCODE -ne 0) { Fail 'could not unpack Node.js.' }
    $newNode = Join-Path $unpacked ($pin.folder + '\node.exe')
    $signature = Get-AuthenticodeSignature -LiteralPath $newNode
    if ($signature.Status -ne 'Valid') { Fail ('node.exe is not validly signed (' + $signature.Status + ').') }
    try { $version = & $newNode -v } catch { Fail ('Windows did not let node.exe run: ' + $_.Exception.Message + '. If Smart App Control blocked it, it is reported in Windows Security > App & browser control.') }
    if ($version -ne ('v' + $pin.version)) { Fail ('node.exe did not start (' + $version + ').') }
    try { Install-Staged @(@{ Staged = (Join-Path $unpacked $pin.folder); Target = $runtime }) } catch { Fail ('could not put the new Node.js in place: ' + $_.Exception.Message) }
    Remove-Item -LiteralPath $unpacked -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $zip -Force
    Ok ('Node.js ' + $pin.version + ' installed, signed by ' + $pin.signer + ', and allowed to run by Windows')
}

# --- 3. App files and libraries -----------------------------------------------------------------------------------
Step '3/6  Confab app'
if ($source.TrimEnd('\') -ieq $app.TrimEnd('\')) { Ok 'Running from the installed app: repairing in place' }
else {
    # The new code is copied beside the installation first, then swapped in as a whole: a copy that stops halfway
    # never mixes old and new files. The speech models in app\assets\models are kept; folders of models an earlier
    # version used ("retired" in assets\live-models.json) are deleted by the model step below.
    $newApp = Join-Path $staging 'app'
    Remove-Item -LiteralPath $newApp -Recurse -Force -ErrorAction SilentlyContinue
    $dirs = @('src', 'scripts', 'docs', 'assets\notices')
    $files = @('package.json', 'package-lock.json', 'README.md', 'THIRD_PARTY_NOTICES.md', 'setup.cmd', 'uninstall.cmd', 'assets\live-models.json', 'assets\runtime.json', 'assets\app.ico', 'assets\english-words.txt.gz')
    # Developer, benchmark, and build-only scripts stay in the repo, not in the user's installed app.
    $excludedScripts = @('benchmark.cjs', 'check-model-updates.cjs', 'compare-normalizer.cjs', 'diagnose-echo.cjs', 'make-icon.ps1', 'package-release.cjs', 'record-test-voice.cjs', 'run-tests.cjs')
    foreach ($dir in $dirs) {
        $roboArgs = @((Join-Path $source $dir), (Join-Path $newApp $dir), '/E', '/NJH', '/NJS', '/NFL', '/NDL', '/NP', '/R:2', '/W:1', '/XD', '__pycache__', 'test')
        if ($dir -eq 'scripts') { $roboArgs += @('/XF') + $excludedScripts }
        & (Join-Path $system32 'robocopy.exe') @roboArgs | Out-Null
        if ($LASTEXITCODE -ge 8) { Fail ('could not copy ' + $dir + ' (robocopy exit ' + $LASTEXITCODE + ').') }
    }
    foreach ($file in $files) {
        $target = Join-Path $newApp $file
        New-Item -ItemType Directory -Path (Split-Path $target) -Force | Out-Null
        try { Copy-Item -LiteralPath (Join-Path $source $file) -Destination $target -Force } catch { Fail ('could not copy ' + $file + ': ' + $_.Exception.Message) }
    }
    try { Install-Staged (@($dirs + $files) | ForEach-Object { @{ Staged = (Join-Path $newApp $_); Target = (Join-Path $app $_) } }) }
    catch { Fail ('could not put the new app files in place (the previous ones are kept): ' + $_.Exception.Message) }
    Remove-Item -LiteralPath $newApp -Recurse -Force -ErrorAction SilentlyContinue
    Ok ('Copied to ' + $app)
}
$lockHash = (Get-FileHash -LiteralPath (Join-Path $app 'package-lock.json') -Algorithm SHA256).Hash
$lockStamp = Join-Path $app 'node_modules\.confab-lock'
$haveModules = (Test-Path -LiteralPath $lockStamp) -and ((Get-Content -LiteralPath $lockStamp -Raw).Trim() -eq $lockHash)
if ($haveModules) { Ok 'Libraries up to date' }
else {
    Info 'Installing the two libraries (koffi, sherpa-onnx-node) from npm, checked against package-lock.json...'
    # Installed into a staging folder and swapped in only when complete: npm ci starts by deleting node_modules, so
    # running it in place would leave no libraries at all if the download failed.
    $env:Path = $runtime + ';' + $env:Path
    $cache = Join-Path $downloads 'npm-cache'
    $newModules = Join-Path $staging 'npm'
    Remove-Item -LiteralPath $newModules -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Path $newModules -Force | Out-Null
    foreach ($file in @('package.json', 'package-lock.json')) { Copy-Item -LiteralPath (Join-Path $app $file) -Destination $newModules -Force }
    Push-Location $newModules
    try { & $node (Join-Path $runtime 'node_modules\npm\bin\npm-cli.js') ci --omit=dev --no-audit --no-fund --no-update-notifier --loglevel=error --cache $cache }
    finally { Pop-Location }
    if ($LASTEXITCODE -ne 0) { Fail 'npm could not install the libraries (the previous ones are kept). Check the internet connection.' }
    Set-Content -LiteralPath (Join-Path $newModules 'node_modules\.confab-lock') -Value $lockHash
    try { Install-Staged @(@{ Staged = (Join-Path $newModules 'node_modules'); Target = (Join-Path $app 'node_modules') }) }
    catch { Fail ('could not put the new libraries in place (the previous ones are kept): ' + $_.Exception.Message) }
    Remove-Item -LiteralPath $newModules, $cache -Recurse -Force -ErrorAction SilentlyContinue
    Ok 'Libraries installed'
}

# --- 4. Speech and face models ------------------------------------------------------------------------------------
Step '4/6  Speech and face models (about 1 GB on first install; checked against assets\live-models.json)'
# The log does not record what node.exe prints, so the reason for a failure comes back in a file as well.
$modelError = Join-Path $env:TEMP 'confab-models-error.txt'
Remove-Item -LiteralPath $modelError -Force -ErrorAction SilentlyContinue
& $node (Join-Path $app 'scripts\models.cjs') fetch --profile $profileDir --error-file $modelError
if ($LASTEXITCODE -ne 0) {
    $reason = 'see above'
    if (Test-Path -LiteralPath $modelError) { $reason = (Get-Content -LiteralPath $modelError -Raw).Trim(); Remove-Item -LiteralPath $modelError -Force -ErrorAction SilentlyContinue }
    Fail ('the models could not be downloaded (' + $reason + ').')
}
Remove-Item -LiteralPath $downloads -Recurse -Force -ErrorAction SilentlyContinue

Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue

# Every file is in place: from here Confab may start.
Set-InstallState $base 'ready'; $script:changing = $false

# --- 5. Background service, login startup, Start menu --------------------------------------------------------------
Step '5/6  Background service'
& powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File (Join-Path $app 'scripts\install-resident.ps1') -StartNow | ForEach-Object { Info $_ }
if ($LASTEXITCODE -ne 0) { Fail 'could not install the background service.' }
New-ItemProperty -LiteralPath $uninstallKey -Name 'EstimatedSize' -Value ([int]((Get-ChildItem -LiteralPath $base -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum / 1KB)) -PropertyType DWord -Force | Out-Null
# Wait for the service to answer.
$healthy = $false
for ($i = 0; $i -lt 40 -and -not $healthy; $i++) {
    Start-Sleep -Milliseconds 500
    $health = & $node -e "require(process.argv[1]).status().then(s=>{if(s)console.log(s.version);process.exit(s?0:1)})" (Join-Path $app 'src\pc\client.cjs') 2>$null
    $healthy = ($LASTEXITCODE -eq 0)
}
if ($healthy) { Ok ('Confab ' + $health + ' is running. Its icon is in the taskbar tray (it may be under the ^ arrow).') }
else { Write-Host '  !   Confab did not answer yet. If no tray icon appears, open the tray menu > Diagnose, or see resident-error.log in %LOCALAPPDATA%\Confab\resident.' -ForegroundColor Yellow }

# --- 6. Agents -----------------------------------------------------------------------------------------------------
Step '6/6  Coding agents (for talk-back)'
$list = (& $node (Join-Path $app 'scripts\agents.cjs') list --json) | ConvertFrom-Json
$found = @($list | Where-Object { $_.installed -or $_.connected })
if (-not $found.Count) { Info 'No supported agent found on this PC. Dictation works in any app; connect an agent later from the tray menu > Connect agents.' }
$wanted = @()
if ($Agents -notin @('ask', 'all', 'none')) { $wanted = $Agents.Split(',') | ForEach-Object { $_.Trim() } }
foreach ($agent in $found) {
    $label = $agent.name.PadRight(13)
    if ($agent.state -eq 'connected' -or $agent.state -eq 'needs-restart') { Ok ($label + 'already connected'); continue }
    $offer = 'Connect'; if ($agent.connected) { $offer = 'Repair the connection to' }
    # Needs action (Codex: hooks not trusted yet) is repaired by connecting again, which has Codex trust them.
    if ($agent.state -eq 'needs-action') { Info ($label + $agent.detail) }
    $yes = $false
    if ($Agents -eq 'all') { $yes = $true }
    elseif ($Agents -eq 'ask') { $answer = Read-Host ('  ' + $offer + ' ' + $agent.name + '? [Y/n]'); $yes = ($answer -eq '' -or $answer -match '^[yY]') }
    else { $yes = $wanted -contains $agent.id }
    if (-not $yes) { Info ($label + 'not connected (connect later from the tray menu > Connect agents)'); continue }
    $result = (& $node (Join-Path $app 'scripts\agents.cjs') connect $agent.id --json) | ConvertFrom-Json
    if ($result.error) { Write-Host ('  X   ' + $agent.name + ': ' + $result.error) -ForegroundColor Red; continue }
    Ok ($label + 'connected')
    if ($result.trustError) { Write-Host ('      Codex could not be asked to trust the hooks: ' + $result.trustError) -ForegroundColor Yellow }
    if ($result.step) { Write-Host ('      One step left in ' + $agent.name + ': ' + $result.step) -ForegroundColor Yellow }
    if ($result.state -eq 'needs-restart' -and $result.restart) { Write-Host ('      ' + $result.restart) -ForegroundColor Yellow }
}

Write-Host ''
Write-Host 'Confab is installed.' -ForegroundColor Green
Write-Host '  Ctrl+Shift+8  dictate          Ctrl+Shift+7  dictate with talk-back          Ctrl+Shift+6  voice mode'
Write-Host '  Tray icon menu: Connect agents, Diagnose, Uninstall.'
Write-Host '  To remove it later: tray menu > Uninstall Confab, or Settings > Apps > Installed apps > Confab > Uninstall.'
Close-Setup 0
