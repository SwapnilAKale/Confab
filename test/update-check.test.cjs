'use strict';
const { test } = require('node:test'),
  assert = require('node:assert/strict');
const fs = require('node:fs'),
  path = require('node:path'),
  http = require('node:http'),
  crypto = require('node:crypto'),
  { spawn, spawnSync } = require('node:child_process');
const updater = require('../src/pc/update-check.cjs');
const packager = require('../scripts/package-release.cjs');
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'test-output', 'update-check');

function scratch(name) {
  const dir = path.join(
    OUT,
    name + '-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6)
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test('version comparison and manifest validation accept only newer semver, GitHub release URLs, and valid checksums', () => {
  assert.equal(updater.isNewerVersion('0.8.1', '0.8.0'), true);
  assert.equal(updater.isNewerVersion('0.10.0', '0.9.9'), true);
  assert.equal(updater.isNewerVersion('1.0.0', '0.9.9'), true);
  assert.equal(updater.isNewerVersion('v0.9.0', '0.8.0'), true);
  assert.equal(updater.isNewerVersion('0.8.0', '0.8.0'), false);
  assert.equal(updater.isNewerVersion('0.7.9', '0.8.0'), false);
  assert.equal(updater.isNewerVersion('bad', '0.8.0'), false);

  const hash = 'a'.repeat(64);
  const valid = updater.validateManifest({
    version: '0.9.0',
    url: updater.RELEASES_PREFIX + 'tag/v0.9.0',
    sha256: hash
  });
  assert.deepEqual(valid, {
    version: '0.9.0',
    url: updater.RELEASES_PREFIX + 'tag/v0.9.0',
    asset: 'Confab-v0.9.0.zip',
    downloadUrl: updater.RELEASES_PREFIX + 'download/v0.9.0/Confab-v0.9.0.zip',
    sha256: hash
  });
  assert.equal(
    updater.validateManifest({ version: '0.9.0', url: updater.RELEASES_PREFIX + 'tag/v0.9.0' }),
    null,
    'a release without a SHA-256 is rejected: it could not be verified'
  );
  assert.equal(updater.validateManifest({ version: '0.9.0', sha256: null }), null, 'a null sha256 is rejected');
  const withHash = updater.validateManifest({
    version: '0.9.0',
    url: updater.RELEASES_PREFIX + 'tag/v0.9.0',
    asset: 'Confab-v0.9.0.zip',
    downloadUrl: updater.RELEASES_PREFIX + 'download/v0.9.0/Confab-v0.9.0.zip',
    sha256: hash.toUpperCase(),
    size: 12345
  });
  assert.deepEqual(withHash, {
    version: '0.9.0',
    url: updater.RELEASES_PREFIX + 'tag/v0.9.0',
    asset: 'Confab-v0.9.0.zip',
    downloadUrl: updater.RELEASES_PREFIX + 'download/v0.9.0/Confab-v0.9.0.zip',
    sha256: hash,
    size: 12345
  });
  assert.equal(
    updater.validateManifest({ version: '0.9.0', sha256: hash, url: 'https://evil.example/Confab.zip' }),
    null,
    'foreign URLs are rejected'
  );
  assert.equal(
    updater.validateManifest({ version: '0.9.0', sha256: hash, downloadUrl: 'https://evil.example/Confab-v0.9.0.zip' }),
    null,
    'foreign downloadUrl is rejected'
  );
  assert.equal(
    updater.validateManifest({ version: '0.9.0', sha256: hash, asset: '../evil.zip' }),
    null,
    'bad asset name is rejected'
  );
  assert.equal(updater.validateManifest({ version: '0.9.0', sha256: 'not-a-hash' }), null, 'bad sha256 is rejected');
  assert.equal(
    updater.validateManifest({ version: '0.9.0', sha256: hash, size: -5 }),
    null,
    'non-positive size is rejected'
  );
  assert.equal(
    updater.validateManifest({ version: '0.9.0', sha256: hash, url: updater.RELEASES_PREFIX + 'tag/v0.9.0" --bad' }),
    null,
    'URLs with quotes or spaces are rejected'
  );
  assert.equal(
    updater.validateManifest({ version: 'not-semver', sha256: hash, url: updater.RELEASES_PREFIX + 'latest' }),
    null
  );
});

test('UpdateChecker checks once per 24h, supports manual checkNow, notifies once per version, persists across restarts, and clears after upgrade', async t => {
  const hash = 'b'.repeat(64);
  let payload = { version: '0.9.0', url: updater.RELEASES_PREFIX + 'tag/v0.9.0', sha256: hash },
    status = 200,
    hits = 0;
  const srv = http.createServer((req, res) => {
    hits++;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => srv.close(r)));
  const url = 'http://127.0.0.1:' + srv.address().port + '/latest.json';
  const profile = scratch('checker');
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));

  const expected = v => ({
    version: v,
    url: updater.RELEASES_PREFIX + 'tag/v' + v,
    asset: 'Confab-v' + v + '.zip',
    downloadUrl: updater.RELEASES_PREFIX + 'download/v' + v + '/Confab-v' + v + '.zip',
    sha256: hash
  });

  let now = 1_000_000;
  const events = [];
  const c1 = new updater.UpdateChecker({
    profile,
    currentVersion: '0.8.0',
    url,
    clock: () => now,
    onUpdate: e => events.push(e)
  });
  t.after(() => c1.close());
  assert.equal(c1.available, null);

  // First check finds v0.9.0 and notifies.
  await c1.checkIfDue();
  assert.equal(hits, 1);
  assert.deepEqual(c1.available, expected('0.9.0'));
  assert.deepEqual(events, [{ ...expected('0.9.0'), notify: true, manual: false }]);

  // Within 24h, no second background request is made.
  now += 12 * 60 * 60 * 1000;
  await c1.checkIfDue();
  assert.equal(hits, 1, 'throttled to once per 24 hours');

  // Manual checkNow bypasses the 24h throttle and reports the update.
  const manual1 = await c1.checkNow();
  assert.equal(hits, 2);
  assert.equal(manual1.status, 'update');
  assert.deepEqual(manual1.update, expected('0.9.0'));

  // After 24h, background re-checks but does not notify again for the same version.
  now += 25 * 60 * 60 * 1000;
  await c1.checkIfDue();
  assert.equal(hits, 3);
  assert.equal(events.at(-1).notify, false, 'does not repeat background notification for the same version');

  // Restarting on the same old version restores the cached update without hitting the network.
  const c2 = new updater.UpdateChecker({ profile, currentVersion: '0.8.0', url, clock: () => now });
  t.after(() => c2.close());
  assert.deepEqual(c2.available, expected('0.9.0'));
  await c2.checkIfDue();
  assert.equal(hits, 3, 'cached timestamp survives restart');

  // A newer version triggers a fresh notification.
  now += 25 * 60 * 60 * 1000;
  payload = { version: '0.10.0', url: updater.RELEASES_PREFIX + 'tag/v0.10.0', sha256: hash };
  const events2 = [];
  const c3 = new updater.UpdateChecker({
    profile,
    currentVersion: '0.8.0',
    url,
    clock: () => now,
    onUpdate: e => events2.push(e)
  });
  t.after(() => c3.close());
  await c3.checkIfDue();
  assert.equal(hits, 4);
  assert.deepEqual(events2, [{ ...expected('0.10.0'), notify: true, manual: false }]);

  // After upgrading to v0.10.0, the cached update clears immediately and checkNow reports up-to-date.
  const c4 = new updater.UpdateChecker({ profile, currentVersion: '0.10.0', url, clock: () => now });
  t.after(() => c4.close());
  assert.equal(c4.available, null);
  const upToDate = await c4.checkNow();
  assert.equal(hits, 5);
  assert.deepEqual(upToDate, { status: 'up-to-date', currentVersion: '0.10.0' });

  // Offline / error responses fail silently in background, report error on checkNow, and keep previous state.
  now += 25 * 60 * 60 * 1000;
  status = 500;
  payload = 'error';
  await c3.checkIfDue();
  assert.deepEqual(c3.available, expected('0.10.0'));
  const errRes = await c3.checkNow();
  assert.equal(errRes.status, 'error');
  assert.deepEqual(c3.available, expected('0.10.0'));

  // Disabling prevents background checks, but explicit checkNow still works when the user asks.
  c3.setEnabled(false);
  assert.equal(c3.available, null);
  const before = hits;
  await c3.checkIfDue({ force: true });
  assert.equal(hits, before);
  status = 200;
  payload = { version: '0.11.0', url: updater.RELEASES_PREFIX + 'tag/v0.11.0', sha256: hash };
  const manualWhileOff = await c3.checkNow();
  assert.equal(hits, before + 1);
  assert.equal(manualWhileOff.status, 'update');
  assert.deepEqual(c3.available, expected('0.11.0'));

  // A newer release whose manifest has no SHA-256 is not offered: the last verified one stays.
  payload = { version: '0.12.0', url: updater.RELEASES_PREFIX + 'tag/v0.12.0' };
  assert.equal((await c3.checkNow()).status, 'error');
  assert.deepEqual(c3.available, expected('0.11.0'));
});

test('package-release builds Confab-vX.Y.Z.zip and latest.json with sha256/size matching setup.ps1 and validates tags', t => {
  const outDir = scratch('release');
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.throws(() => packager.pack(ROOT, { outDir, tag: 'v0.0.1' }), /does not match package\.json version/);

  const res = packager.pack(ROOT, { outDir, tag: 'v' + pkg.version });
  assert.equal(path.basename(res.zipPath), 'Confab-v' + pkg.version + '.zip');
  assert.ok(fs.existsSync(res.zipPath));
  assert.ok(fs.existsSync(res.manifestPath));
  const manifest = JSON.parse(fs.readFileSync(res.manifestPath, 'utf8'));
  const zipBytes = fs.readFileSync(res.zipPath);
  const zipSha = crypto.createHash('sha256').update(zipBytes).digest('hex');
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.tag, 'v' + pkg.version);
  assert.equal(manifest.asset, 'Confab-v' + pkg.version + '.zip');
  assert.equal(
    manifest.downloadUrl,
    updater.RELEASES_PREFIX + 'download/v' + pkg.version + '/Confab-v' + pkg.version + '.zip'
  );
  assert.equal(manifest.size, zipBytes.length);
  assert.equal(manifest.sha256, zipSha);
  assert.deepEqual(updater.validateManifest(manifest), {
    version: pkg.version,
    url: manifest.url,
    asset: manifest.asset,
    downloadUrl: manifest.downloadUrl,
    sha256: zipSha,
    size: zipBytes.length
  });

  // Every file/dir setup.ps1 copies must be in the release package list, and dev-script exclusions stay in sync.
  const setupPs1 = fs.readFileSync(path.join(ROOT, 'scripts', 'setup.ps1'), 'utf8');
  const dirsMatch = /\$dirs\s*=\s*@\(([^)]+)\)/.exec(setupPs1);
  const filesMatch = /\$files\s*=\s*@\(([^)]+)\)/.exec(setupPs1);
  const exclMatch = /\$excludedScripts\s*=\s*@\(([^)]+)\)/.exec(setupPs1);
  const parseList = m => [...m[1].matchAll(/'([^']+)'/g)].map(x => x[1].replace(/\\/g, '/'));
  for (const d of parseList(dirsMatch)) assert.ok(packager.RELEASE_DIRS.includes(d), 'release includes setup dir ' + d);
  for (const f of parseList(filesMatch))
    assert.ok(packager.RELEASE_FILES.includes(f), 'release includes setup file ' + f);
  assert.deepEqual(
    parseList(exclMatch)
      .map(name => 'scripts/' + name)
      .sort(),
    [...packager.EXCLUDED_PATHS].sort(),
    'setup.ps1 and package-release.cjs exclude the same dev-only scripts'
  );

  // Unpack the zip and check key files, line endings, and exclusions.
  if (process.platform === 'win32') {
    const unpacked = path.join(outDir, 'unpacked');
    fs.mkdirSync(unpacked, { recursive: true });
    const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    assert.equal(spawnSync(tar, ['-xf', res.zipPath, '-C', unpacked]).status, 0);
    assert.ok(fs.existsSync(path.join(unpacked, 'setup.cmd')));
    assert.ok(fs.existsSync(path.join(unpacked, 'LICENSE')));
    assert.ok(fs.existsSync(path.join(unpacked, 'src', 'pc', 'update-check.cjs')));
    assert.ok(fs.existsSync(path.join(unpacked, 'scripts', 'update.ps1')));
    assert.ok(fs.existsSync(path.join(unpacked, 'scripts', 'prompt.cjs')));
    assert.equal(fs.existsSync(path.join(unpacked, 'test')), false, 'tests are excluded from release archive');
    assert.equal(
      fs.existsSync(path.join(unpacked, 'src', 'adapters', 'claude-code', 'test')),
      false,
      'nested adapter tests are excluded from release archive'
    );
    for (const rel of packager.EXCLUDED_PATHS) {
      assert.equal(fs.existsSync(path.join(unpacked, rel)), false, rel + ' is excluded from release archive');
    }
    assert.equal(fs.existsSync(path.join(unpacked, 'node_modules')), false, 'node_modules is excluded');
    const setupCmd = fs.readFileSync(path.join(unpacked, 'setup.cmd'), 'utf8');
    assert.ok(setupCmd.includes('\r\n'), 'setup.cmd keeps Windows CRLF line endings');
  }
});

test(
  'update.ps1 downloads, verifies SHA-256/size, extracts outside Confab staging, and preserves source if called from staging',
  { skip: process.platform !== 'win32' },
  async t => {
    const dir = scratch('self-update-e2e');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const localApp = path.join(dir, 'localappdata');
    const stagingKeep = path.join(localApp, 'Confab', 'staging', 'update-keep');
    const stagingStale = path.join(localApp, 'Confab', 'staging', 'stale');
    fs.mkdirSync(path.join(stagingKeep, 'scripts'), { recursive: true });
    fs.mkdirSync(stagingStale, { recursive: true });
    fs.copyFileSync(
      path.join(ROOT, 'scripts', 'windows-shell.ps1'),
      path.join(stagingKeep, 'scripts', 'windows-shell.ps1')
    );
    const ps = path.join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe'
    );
    const keepCheck = spawnSync(
      ps,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `. '${path.join(stagingKeep, 'scripts', 'windows-shell.ps1')}'; Remove-InterruptedLeftovers '${path.join(localApp, 'Confab')}'`
      ],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(keepCheck.status, 0, keepCheck.stderr);
    assert.equal(
      fs.existsSync(stagingKeep),
      true,
      'Remove-InterruptedLeftovers must preserve its own staging source folder'
    );
    assert.equal(fs.existsSync(stagingStale), false, 'stale staging folders are still removed');

    // Build a minimal update archive whose setup.ps1 simulates Remove-InterruptedLeftovers + verifies its files remain intact.
    const srcArchiveRoot = path.join(dir, 'archive-src');
    fs.mkdirSync(path.join(srcArchiveRoot, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(srcArchiveRoot, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(srcArchiveRoot, 'assets', 'live-models.json'), '{}');
    fs.copyFileSync(
      path.join(ROOT, 'scripts', 'windows-shell.ps1'),
      path.join(srcArchiveRoot, 'scripts', 'windows-shell.ps1')
    );
    const marker = path.join(dir, 'setup-ran.json');
    fs.writeFileSync(
      path.join(srcArchiveRoot, 'scripts', 'setup.ps1'),
      [
        'param([string]$Agents = "ask")',
        '$ErrorActionPreference = "Stop"',
        '$base = Join-Path $env:LOCALAPPDATA "Confab"',
        'New-Item -ItemType Directory -Path (Join-Path $base "staging\\old-leftover") -Force | Out-Null',
        '. (Join-Path $PSScriptRoot "windows-shell.ps1")',
        'Remove-InterruptedLeftovers $base',
        '$alive = Test-Path -LiteralPath (Join-Path $PSScriptRoot "windows-shell.ps1")',
        `[IO.File]::WriteAllText(${JSON.stringify(marker)}, (@{ agents = $Agents; source = $PSScriptRoot; alive = $alive } | ConvertTo-Json -Compress))`
      ].join('\r\n')
    );
    const zipPath = path.join(dir, 'Confab-v9.9.9.zip');
    const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    assert.equal(spawnSync(tar, ['-a', '-cf', zipPath, '-C', srcArchiveRoot, '.']).status, 0);
    const zipBytes = fs.readFileSync(zipPath);
    const zipSha = crypto.createHash('sha256').update(zipBytes).digest('hex');

    let downloads = 0;
    const srv = http.createServer((req, res) => {
      downloads++;
      res.writeHead(200, { 'content-type': 'application/zip', 'content-length': zipBytes.length });
      res.end(zipBytes);
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => srv.close(r)));

    const url = 'http://127.0.0.1:' + srv.address().port + '/Confab-v9.9.9.zip';
    const runUpdate = extra =>
      new Promise((resolve, reject) => {
        const child = spawn(
          ps,
          [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            path.join(ROOT, 'scripts', 'update.ps1'),
            '-ReleasesPrefix',
            updater.RELEASES_PREFIX,
            '-DownloadUrl',
            url,
            '-Version',
            '9.9.9',
            ...extra
          ],
          {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            env: { ...process.env, LOCALAPPDATA: localApp, CONFAB_ALLOW_LOCAL_UPDATE: '1', CONFAB_UPDATE_NO_UI: '1' }
          }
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
        child.on('close', status => resolve({ status, stdout, stderr }));
      });
    // Without a SHA-256 nothing is downloaded or installed.
    const unverified = await runUpdate(['-Size', String(zipBytes.length)]);
    assert.equal(unverified.status, 1, unverified.stdout + '\n' + unverified.stderr);
    assert.match(unverified.stdout, /Refused update without a valid SHA-256/);
    assert.equal(downloads, 0, 'an update without a SHA-256 is refused before the download');
    assert.equal(fs.existsSync(marker), false, 'setup must not run for an unverified update');
    const runRes = await runUpdate(['-Sha256', zipSha, '-Size', String(zipBytes.length)]);
    assert.equal(runRes.status, 0, runRes.stdout + '\n' + runRes.stderr);
    assert.equal(downloads, 1);
    const ran = JSON.parse(fs.readFileSync(marker, 'utf8'));
    assert.equal(ran.agents, 'none');
    assert.equal(ran.alive, true);
    assert.equal(
      ran.source.toLowerCase().startsWith(localApp.toLowerCase()),
      false,
      'update.ps1 must extract outside LOCALAPPDATA\\Confab'
    );
  }
);
