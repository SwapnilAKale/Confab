'use strict';
// Task 3: scripts/update.ps1 takes the release repository from its caller (-ReleasesPrefix) instead of a hard-coded
// owner/repo, and startSelfUpdate passes RELEASES_PREFIX from src/pc/update-check.cjs.
// Every run of update.ps1 here redirects LOCALAPPDATA and TEMP to a scratch folder and sets CONFAB_UPDATE_NO_UI=1,
// and routes any HTTPS download through a local fake proxy (HTTPS_PROXY), so nothing is fetched from the internet and
// an installed Confab is never touched.
const { test } = require('node:test'),
  assert = require('node:assert/strict');
const fs = require('node:fs'),
  path = require('node:path'),
  http = require('node:http'),
  crypto = require('node:crypto'),
  { spawn, spawnSync } = require('node:child_process');
const updater = require('../src/pc/update-check.cjs');
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'test-output', 'update-repo-source');
const WIN = process.platform === 'win32';
const PS = path.join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe'
);
const UPDATE_PS1 = path.join(ROOT, 'scripts', 'update.ps1');
const OTHER_PREFIX = 'https://github.com/someone-else/Confab-fork/releases/';

function scratch(name) {
  const dir = path.join(
    OUT,
    name + '-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6)
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// A minimal release archive whose setup.ps1 only records that it ran.
async function fixture(t, name) {
  const dir = scratch(name);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const localApp = path.join(dir, 'localappdata'),
    temp = path.join(dir, 'temp');
  fs.mkdirSync(localApp, { recursive: true });
  fs.mkdirSync(temp, { recursive: true });
  const src = path.join(dir, 'archive-src');
  fs.mkdirSync(path.join(src, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(src, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(src, 'assets', 'live-models.json'), '{}');
  const marker = path.join(dir, 'setup-ran.txt');
  fs.writeFileSync(
    path.join(src, 'scripts', 'setup.ps1'),
    ['param([string]$Agents = "ask")', `[IO.File]::WriteAllText(${JSON.stringify(marker)}, $Agents)`].join('\r\n')
  );
  const zip = path.join(dir, 'Confab-v9.9.9.zip');
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  assert.equal(spawnSync(tar, ['-a', '-cf', zip, '-C', src, '.']).status, 0, 'fixture archive is built');
  const bytes = fs.readFileSync(zip);
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  // One server is both the local download host and the HTTPS proxy: any CONNECT (an attempt to download from
  // github.com) is counted and refused, so no real network access ever happens.
  const hits = { get: 0, connect: [] };
  const srv = http.createServer((req, res) => {
    hits.get++;
    res.writeHead(200, { 'content-type': 'application/zip', 'content-length': bytes.length });
    res.end(bytes);
  });
  srv.on('connect', (req, socket) => {
    hits.connect.push(req.url);
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(
    () =>
      new Promise(r => {
        srv.closeAllConnections?.();
        srv.close(r);
      })
  );
  const port = srv.address().port;
  const localUrl = 'http://127.0.0.1:' + port + '/Confab-v9.9.9.zip';
  const run = (args, { allowLocal = true } = {}) =>
    new Promise((resolve, reject) => {
      const env = {
        ...process.env,
        LOCALAPPDATA: localApp,
        TEMP: temp,
        TMP: temp,
        CONFAB_UPDATE_NO_UI: '1',
        HTTPS_PROXY: 'http://127.0.0.1:' + port,
        https_proxy: 'http://127.0.0.1:' + port,
        NO_PROXY: '',
        no_proxy: ''
      };
      delete env.CONFAB_ALLOW_LOCAL_UPDATE;
      if (allowLocal) env.CONFAB_ALLOW_LOCAL_UPDATE = '1';
      const child = spawn(
        PS,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          UPDATE_PS1,
          '-Version',
          '9.9.9',
          ...args
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env }
      );
      let stdout = '',
        stderr = '';
      child.stdout.on('data', d => {
        stdout += d;
      });
      child.stderr.on('data', d => {
        stderr += d;
      });
      child.on('error', reject);
      child.on('close', status =>
        resolve({ status, stdout, stderr, out: 'exit ' + status + '\nstdout:\n' + stdout + '\nstderr:\n' + stderr })
      );
    });
  return { dir, localApp, marker, bytes, sha, hits, localUrl, run };
}

function assertRefused(f, r, why) {
  assert.equal(r.status, 1, why + ': exit code 1\n' + r.out);
  assert.match(r.stdout, /Refused/, why + ': a "Refused" line on stdout\n' + r.out);
  assert.equal(f.hits.get, 0, why + ': nothing is downloaded from the local server');
  assert.deepEqual(f.hits.connect, [], why + ': nothing is downloaded from GitHub');
  assert.equal(fs.existsSync(f.marker), false, why + ': setup must not run');
}

test('update.ps1 contains no hard-coded repository owner or name', () => {
  const text = fs.readFileSync(UPDATE_PS1, 'utf8');
  assert.equal(/SwapnilAKale/i.test(text), false, 'update.ps1 must not name the repository owner');
  assert.equal(
    /github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases/i.test(text),
    false,
    'update.ps1 must not contain a literal GitHub releases URL'
  );
  assert.equal(/\$ReleasesPrefix\b/.test(text), true, 'update.ps1 declares a -ReleasesPrefix parameter');
});

test('update.ps1 refuses when -ReleasesPrefix is missing', { skip: !WIN }, async t => {
  const f = await fixture(t, 'missing-prefix');
  assertRefused(
    f,
    await f.run(['-DownloadUrl', f.localUrl, '-Sha256', f.sha, '-Size', String(f.bytes.length)]),
    'missing -ReleasesPrefix'
  );
});

test(
  'update.ps1 refuses a -ReleasesPrefix that is not exactly https://github.com/<owner>/<repo>/releases/',
  { skip: !WIN },
  async t => {
    const f = await fixture(t, 'bad-prefix');
    const bad = [
      '',
      'https://github.com/someone-else/Confab-fork/releases', // no trailing slash
      'http://github.com/someone-else/Confab-fork/releases/', // not https
      'https://github.com/someone-else/releases/', // owner only
      'https://github.com/someone-else/Confab-fork/extra/releases/', // extra path segment
      'https://github.com/someone-else/Confab-fork/releases/download/', // longer than the releases root
      'https://evil.example/someone-else/Confab-fork/releases/', // not github.com
      'https://github.com.evil.example/someone-else/Confab-fork/releases/',
      'https://github.com/someone else/Confab-fork/releases/', // whitespace
      'https://github.com//Confab-fork/releases/', // empty owner
      'https://github.com/someone-else/Confab-fork/tags/'
    ];
    for (const prefix of bad) {
      assertRefused(
        f,
        await f.run(['-ReleasesPrefix', prefix, '-DownloadUrl', f.localUrl, '-Sha256', f.sha]),
        'prefix ' + JSON.stringify(prefix)
      );
    }
  }
);

test('update.ps1 refuses a -DownloadUrl that does not start with -ReleasesPrefix', { skip: !WIN }, async t => {
  const f = await fixture(t, 'url-outside-prefix');
  const cases = [
    // The previously hard-coded repository is no longer special.
    'https://github.com/SwapnilAKale/Confab/releases/download/v9.9.9/Confab-v9.9.9.zip',
    'https://github.com/someone-else/Confab-fork2/releases/download/v9.9.9/Confab-v9.9.9.zip',
    'https://github.com/someone-else/releases/download/v9.9.9/Confab-v9.9.9.zip',
    'https://example.com/someone-else/Confab-fork/releases/download/v9.9.9/Confab-v9.9.9.zip'
  ];
  for (const url of cases) {
    assertRefused(
      f,
      await f.run(['-ReleasesPrefix', OTHER_PREFIX, '-DownloadUrl', url, '-Sha256', f.sha], { allowLocal: false }),
      'url ' + url
    );
  }
});

test('update.ps1 allows a 127.0.0.1 download only with CONFAB_ALLOW_LOCAL_UPDATE=1', { skip: !WIN }, async t => {
  const f = await fixture(t, 'local-exception');
  assertRefused(
    f,
    await f.run(['-ReleasesPrefix', OTHER_PREFIX, '-DownloadUrl', f.localUrl, '-Sha256', f.sha], { allowLocal: false }),
    'local URL without CONFAB_ALLOW_LOCAL_UPDATE'
  );
});

test('update.ps1 with a valid -ReleasesPrefix still requires a valid -Sha256', { skip: !WIN }, async t => {
  const f = await fixture(t, 'prefix-no-sha');
  const r = await f.run(['-ReleasesPrefix', OTHER_PREFIX, '-DownloadUrl', f.localUrl, '-Size', String(f.bytes.length)]);
  assertRefused(f, r, 'no -Sha256');
  assert.match(r.stdout, /Refused update without a valid SHA-256/, r.out);
});

test(
  'update.ps1 with a valid -ReleasesPrefix installs a verified local test archive (positive path)',
  { skip: !WIN },
  async t => {
    const f = await fixture(t, 'positive');
    const r = await f.run([
      '-ReleasesPrefix',
      OTHER_PREFIX,
      '-DownloadUrl',
      f.localUrl,
      '-Sha256',
      f.sha,
      '-Size',
      String(f.bytes.length)
    ]);
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.stdout, /Refused/, r.out);
    assert.equal(f.hits.get, 1, 'downloaded once');
    assert.equal(fs.readFileSync(f.marker, 'utf8'), 'none', 'setup.ps1 ran with -Agents none');
  }
);

test(
  'update.ps1 with a valid -ReleasesPrefix still checks -Sha256 and -Size against the download',
  { skip: !WIN },
  async t => {
    const f = await fixture(t, 'checks');
    const badSize = await f.run([
      '-ReleasesPrefix',
      OTHER_PREFIX,
      '-DownloadUrl',
      f.localUrl,
      '-Sha256',
      f.sha,
      '-Size',
      String(f.bytes.length + 1)
    ]);
    assert.equal(badSize.status, 1, badSize.out);
    assert.match(badSize.stdout, /size mismatch/i, badSize.out);
    const badSha = await f.run([
      '-ReleasesPrefix',
      OTHER_PREFIX,
      '-DownloadUrl',
      f.localUrl,
      '-Sha256',
      '0'.repeat(64)
    ]);
    assert.equal(badSha.status, 1, badSha.out);
    assert.match(badSha.stdout, /SHA-256 mismatch/i, badSha.out);
    assert.equal(fs.existsSync(f.marker), false, 'setup must not run for an archive that fails verification');
  }
);

test(
  'update.ps1 accepts a GitHub download URL under any well-formed -ReleasesPrefix (not only the original repository)',
  { skip: !WIN },
  async t => {
    const f = await fixture(t, 'github-url-accepted');
    // The URL passes the gate, so curl tries to fetch it; the fake proxy refuses the CONNECT, so the download fails.
    const url = OTHER_PREFIX + 'download/v9.9.9/Confab-v9.9.9.zip';
    const r = await f.run(['-ReleasesPrefix', OTHER_PREFIX, '-DownloadUrl', url, '-Sha256', f.sha], {
      allowLocal: false
    });
    assert.equal(r.status, 1, r.out);
    assert.doesNotMatch(r.stdout, /Refused/, 'a URL under the given prefix is not refused\n' + r.out);
    assert.ok(
      f.hits.connect.length >= 1 && f.hits.connect.every(h => h === 'github.com:443'),
      'the download was attempted (through the fake proxy): ' + JSON.stringify(f.hits.connect) + '\n' + r.out
    );
    assert.match(r.stdout, /Download failed/, r.out);
    assert.equal(fs.existsSync(f.marker), false);
  }
);

// Windows PowerShell started from PowerShell 7 (a PowerShell 7 window, GitHub Actions) inherits PowerShell 7's module
// folders first in PSModulePath. Their Microsoft.PowerShell.Utility cannot load in Windows PowerShell, so Get-FileHash
// goes missing ("not recognized"). This builds such a folder: like the real one, its manifest reads fine but the
// library it loads does not (here it is not a library at all). `where` is the install layout: the normal one, or the
// Microsoft Store one, whose folder is not named "PowerShell".
// On GitHub the tests run inside PowerShell 7, so the update.ps1 tests above also cover the real module folders.
const PS7_LAYOUTS = {
  installed: ['PowerShell', '7', 'Modules'],
  store: ['WindowsApps', 'Microsoft.PowerShell_7.7.0.0_x64__8wekyb3d8bbwe', 'Modules']
};
function powershell7ModulePath(dir, where = PS7_LAYOUTS.installed) {
  const modules = path.join(dir, ...where);
  const utility = path.join(modules, 'Microsoft.PowerShell.Utility');
  fs.mkdirSync(utility, { recursive: true });
  fs.writeFileSync(
    path.join(utility, 'Microsoft.PowerShell.Utility.psd1'),
    [
      '@{',
      "  GUID = '1DA87E53-152B-403E-98DC-74D7B4D63D59'",
      "  ModuleVersion = '7.0.0.0'",
      "  CompatiblePSEditions = @('Core')",
      "  PowerShellVersion = '3.0'",
      "  NestedModules = @('Microsoft.PowerShell.Commands.Utility.dll')",
      "  CmdletsToExport = @('Get-FileHash')",
      '}'
    ].join('\r\n')
  );
  fs.writeFileSync(path.join(utility, 'Microsoft.PowerShell.Commands.Utility.dll'), 'not a real assembly');
  return modules + ';' + (process.env.PSModulePath || '');
}
const hashCommand = file => `(Get-FileHash -LiteralPath '${file}' -Algorithm SHA256).Hash`;

test('the stand-in PowerShell 7 module folder does break Get-FileHash in Windows PowerShell', { skip: !WIN }, t => {
  const dir = scratch('ps7-control');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [layout, where] of Object.entries(PS7_LAYOUTS)) {
    const r = spawnSync(PS, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', hashCommand(UPDATE_PS1)], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, PSModulePath: powershell7ModulePath(dir, where) }
    });
    assert.notEqual(r.status, 0, layout + ': without a fix, Get-FileHash must fail here\n' + r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /Get-FileHash/, layout + '\n' + r.stdout + r.stderr);
  }
});

test('update.ps1 and setup.ps1 fix the module folders before their first Get-FileHash', { skip: !WIN }, t => {
  const dir = scratch('ps7-block');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [layout, where] of Object.entries(PS7_LAYOUTS))
    for (const name of ['update.ps1', 'setup.ps1']) {
      const text = fs.readFileSync(path.join(ROOT, 'scripts', name), 'utf8');
      const start = text.indexOf("if ($PSVersionTable.PSEdition -ne 'Core') {");
      assert.ok(start > 0, name + ' has the module-folder clean-up');
      const end = text.indexOf('\n}', start) + 2;
      assert.ok(
        end > start && end < text.indexOf('Get-FileHash -LiteralPath'),
        name + ': the clean-up comes before Get-FileHash'
      );
      // Run only that block (setup.ps1 itself is never run by the tests), then the command it protects.
      const r = spawnSync(
        PS,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          text.slice(start, end) + '\r\n' + hashCommand(UPDATE_PS1)
        ],
        {
          encoding: 'utf8',
          windowsHide: true,
          env: { ...process.env, PSModulePath: powershell7ModulePath(dir, where) }
        }
      );
      assert.equal(r.status, 0, name + ' (' + layout + ')\n' + r.stdout + r.stderr);
      assert.match(r.stdout.trim(), /^[A-F0-9]{64}$/, name + ' (' + layout + ')\n' + r.stdout + r.stderr);
    }
});

// Fake update.ps1 that records every argument it is given (bound or not) as JSON.
function fakeUpdater(dir, marker) {
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'scripts', 'update.ps1'),
    [
      '$all = @($args | ForEach-Object { [string]$_ })',
      `[IO.File]::WriteAllText(${JSON.stringify(marker)}, (ConvertTo-Json -Compress -InputObject $all))`,
      '$i = [Array]::IndexOf($all, "-SelfCleanup"); if ($i -ge 0 -and $PSCommandPath) { Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue }'
    ].join('\r\n')
  );
}
function argValue(list, name) {
  const i = list.findIndex(a => a.toLowerCase() === name.toLowerCase());
  return i < 0 ? undefined : list[i + 1];
}

test('startSelfUpdate passes -ReleasesPrefix with RELEASES_PREFIX from update-check.cjs', { skip: !WIN }, async t => {
  const { startSelfUpdate } = require('../src/pc/resident.cjs');
  const dir = scratch('start-self-update');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = path.join(dir, 'args.json');
  fakeUpdater(dir, marker);
  const dl = updater.RELEASES_PREFIX + 'download/v9.9.9/Confab-v9.9.9.zip';
  const sha = 'd'.repeat(64);
  const code = await new Promise(resolve =>
    startSelfUpdate(dir, { version: '9.9.9', downloadUrl: dl, sha256: sha, size: 123 }, { onExit: resolve })
  );
  assert.equal(code, 0);
  const args = JSON.parse(fs.readFileSync(marker, 'utf8'));
  assert.equal(argValue(args, '-ReleasesPrefix'), updater.RELEASES_PREFIX, 'args: ' + JSON.stringify(args));
  assert.equal(argValue(args, '-DownloadUrl'), dl);
  assert.equal(argValue(args, '-Sha256'), sha);
  assert.equal(argValue(args, '-Size'), '123');
});

test(
  'startSelfUpdate takes the prefix from update-check.cjs at run time, not a copy of the repository name',
  { skip: !WIN },
  async t => {
    // In a fresh process, RELEASES_PREFIX (and the URL check that uses it) is replaced before resident.cjs loads;
    // the prefix passed to update.ps1 must follow it.
    const dir = scratch('start-self-update-other');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const marker = path.join(dir, 'args.json');
    fakeUpdater(dir, marker);
    const script = `
  const uc=require(${JSON.stringify(path.join(ROOT, 'src', 'pc', 'update-check.cjs'))});
  const prefix=${JSON.stringify(OTHER_PREFIX)},orig=uc.isSafeReleaseUrl;
  uc.RELEASES_PREFIX=prefix;uc.isSafeReleaseUrl=(u,p=prefix)=>orig(u,p);
  setTimeout(()=>{process.stdout.write('TIMEOUT');process.exit(2);},50000);
  const {startSelfUpdate}=require(${JSON.stringify(path.join(ROOT, 'src', 'pc', 'resident.cjs'))});
  startSelfUpdate(${JSON.stringify(dir)},{version:'9.9.9',downloadUrl:prefix+'download/v9.9.9/Confab-v9.9.9.zip',sha256:'e'.repeat(64)},{onExit:c=>{process.stdout.write('EXIT '+c);process.exit(0);}});
 `;
    const r = spawnSync(process.execPath, ['-e', script], {
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
      cwd: ROOT
    });
    assert.equal(r.status, 0, r.stdout + '\n' + r.stderr);
    assert.match(r.stdout, /EXIT 0/, r.stdout + '\n' + r.stderr);
    const args = JSON.parse(fs.readFileSync(marker, 'utf8'));
    assert.equal(argValue(args, '-ReleasesPrefix'), OTHER_PREFIX, 'args: ' + JSON.stringify(args));
  }
);
