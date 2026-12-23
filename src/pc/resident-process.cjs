'use strict';
// The service's process helpers (no state of run()): the tray windows, the release page, the self-updater, message
// boxes and the restart. Re-exported from resident.cjs.
const fs = require('node:fs'),
  path = require('node:path');
const { isSafeReleaseUrl } = require('./update-check.cjs');
// The tray's windows (Connect agents, Diagnose, Uninstall): src/ui/dialogs.ps1 in Windows PowerShell, with a hidden
// console, running the app's scripts with this process's Node.js. Not detached: Windows PowerShell started without
// any console never runs the script. The uninstaller it starts is its own process and outlives this one.
const DIALOGS = ['agents', 'diagnose', 'uninstall', 'vocabulary', 'voice', 'prompt', 'language'];
function openDialog(root, mode, { profile, onExit } = {}) {
  const ps = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  );
  const args = [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    path.join(root, 'src', 'ui', 'dialogs.ps1'),
    '-Mode',
    mode,
    '-Node',
    process.execPath,
    '-Root',
    root
  ];
  if (profile) args.push('-Profile', profile);
  const child = require('node:child_process').spawn(ps, args, {
    stdio: 'ignore',
    windowsHide: true,
    cwd: require('node:os').tmpdir()
  });
  if (onExit) child.once('exit', () => onExit());
  child.unref();
  return child;
}
function openReleaseUrl(url) {
  if (!isSafeReleaseUrl(url)) return;
  const explorer = path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
  require('node:child_process').spawn(explorer, [url], { stdio: 'ignore', windowsHide: true }).unref();
}
// Copies scripts/update.ps1 into %TEMP% and runs it via a detached Node trampoline that spawns Windows PowerShell
// with a hidden console. A non-detached PowerShell child dies when update.ps1 stops resident.cjs, while a detached
// PowerShell process has no console and never runs; the detached Node trampoline bridges both cleanly.
function startSelfUpdate(root, info, { onExit } = {}) {
  if (!info || typeof info.version !== 'string' || !isSafeReleaseUrl(info.downloadUrl))
    throw Error('Invalid update manifest.');
  // Never install an archive that cannot be checked against the release's SHA-256.
  if (typeof info.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(info.sha256))
    throw Error('The update has no SHA-256 to verify the download.');
  const src = path.join(root, 'scripts', 'update.ps1');
  if (!fs.existsSync(src)) throw Error('Updater script is missing: ' + src);
  const os = require('node:os');
  const tempScript = path.join(os.tmpdir(), 'confab-update-' + process.pid + '-' + Date.now() + '.ps1');
  fs.copyFileSync(src, tempScript);
  const ps = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  );
  const psArgs = [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    tempScript,
    '-ReleasesPrefix',
    require('./update-check.cjs').RELEASES_PREFIX,
    '-DownloadUrl',
    info.downloadUrl,
    '-Version',
    info.version,
    '-Sha256',
    info.sha256,
    '-CallerPid',
    String(process.pid),
    '-SelfCleanup'
  ];
  if (info.size) psArgs.push('-Size', String(info.size));
  const trampoline =
    'const {spawn}=require("node:child_process");const [ps,...args]=JSON.parse(process.env.CONFAB_UPDATE_CMD);const c=spawn(ps,args,{stdio:"ignore",windowsHide:true,cwd:process.cwd()});c.once("error",()=>process.exit(1));c.once("exit",code=>process.exit(code??1));';
  const child = require('node:child_process').spawn(process.execPath, ['-e', trampoline], {
    stdio: 'ignore',
    windowsHide: true,
    detached: true,
    cwd: os.tmpdir(),
    env: { ...process.env, CONFAB_UPDATE_CMD: JSON.stringify([ps, ...psArgs]) }
  });
  child.once('error', () => {
    try {
      fs.unlinkSync(tempScript);
    } catch {}
    onExit?.(1);
  });
  child.once('exit', code => onExit?.(code ?? 1));
  child.unref();
  return child;
}
function showUpdateMessage(title, message, kind = 'Information') {
  const ps = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  );
  const script =
    'Add-Type -AssemblyName System.Windows.Forms;[void][System.Windows.Forms.MessageBox]::Show($env:CONFAB_MSG_BODY,$env:CONFAB_MSG_TITLE,"OK",$env:CONFAB_MSG_ICON)';
  require('node:child_process')
    .spawn(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      stdio: 'ignore',
      windowsHide: true,
      cwd: require('node:os').tmpdir(),
      env: {
        ...process.env,
        CONFAB_MSG_TITLE: String(title || 'Confab'),
        CONFAB_MSG_BODY: String(message || ''),
        CONFAB_MSG_ICON: kind === 'Warning' ? 'Warning' : 'Information'
      }
    })
    .unref();
}
// Uses a detached Node.js helper (not PowerShell, which cannot run detached without a console) to wait for this
// resident process to exit and release its single-instance lock, then relaunch resident.cjs with the same root/profile.
function restartResident(
  root,
  profile,
  { waitPid = process.pid, entry = path.join(root, 'src', 'pc', 'resident.cjs') } = {}
) {
  const os = require('node:os');
  const logOut = path.join(profile, 'resident.log');
  const logErr = path.join(profile, 'resident-error.log');
  const helper = [
    'const fs=require("node:fs"),{spawn}=require("node:child_process");',
    'const pid=Number(process.env.CONFAB_RESTART_PID);',
    'const deadline=Date.now()+15000;',
    'const alive=()=>{try{process.kill(pid,0);return true;}catch{return false;}};',
    'function go(){',
    ' if(pid>0&&alive()&&Date.now()<deadline){setTimeout(go,100);return;}',
    ' let out="ignore",err="ignore";',
    ' try{out=fs.openSync(process.env.CONFAB_RESTART_OUT,"w");}catch{}',
    ' try{err=fs.openSync(process.env.CONFAB_RESTART_ERR,"w");}catch{}',
    ' spawn(process.execPath,[process.env.CONFAB_RESTART_ENTRY,process.env.CONFAB_RESTART_ROOT,process.env.CONFAB_RESTART_PROFILE],{cwd:process.env.CONFAB_RESTART_ROOT,detached:true,windowsHide:true,stdio:["ignore",out,err]}).unref();',
    ' if(typeof out==="number")try{fs.closeSync(out);}catch{}',
    ' if(typeof err==="number")try{fs.closeSync(err);}catch{}',
    '}',
    'go();'
  ].join('');
  require('node:child_process')
    .spawn(process.execPath, ['-e', helper], {
      stdio: 'ignore',
      windowsHide: true,
      detached: true,
      cwd: os.tmpdir(),
      env: {
        ...process.env,
        CONFAB_RESTART_PID: String(waitPid),
        CONFAB_RESTART_ENTRY: entry,
        CONFAB_RESTART_ROOT: root,
        CONFAB_RESTART_PROFILE: profile,
        CONFAB_RESTART_OUT: logOut,
        CONFAB_RESTART_ERR: logErr
      }
    })
    .unref();
}
module.exports = { DIALOGS, openDialog, openReleaseUrl, startSelfUpdate, showUpdateMessage, restartResident };
