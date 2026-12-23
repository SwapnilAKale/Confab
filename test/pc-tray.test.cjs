'use strict';
const { test } = require('node:test'),
  assert = require('node:assert/strict');
test(
  'the status badge handles its own window messages, so Windows never marks it not responding',
  { skip: process.platform !== 'win32' },
  t => {
    const k = require('koffi'),
      u = k.load('user32.dll');
    const post = u.func('int __stdcall PostMessageW(void *window, uint32 message, uintptr_t wp, intptr_t lp)');
    const waiting = u.func('uint32 __stdcall GetQueueStatus(uint32 flags)');
    const { Badge } = require('../src/pc/windows-badge-native.cjs');
    const badge = new Badge();
    t.after(() => badge.close());
    badge.pump();
    assert.equal(post(badge.window, 0, 0, 0), 1);
    // GetQueueStatus: the high word lists the kinds of message in the queue now; 0x8 is QS_POSTMESSAGE.
    assert.notEqual((waiting(0x8) >>> 16) & 0x8, 0, 'a posted message waits for the badge');
    badge.pump();
    assert.equal((waiting(0x8) >>> 16) & 0x8, 0, 'pump() handled it; left waiting 5 s, Windows would ghost the badge');
    const worker = require('node:fs').readFileSync(require.resolve('../src/pc/windows-tray-worker.cjs'), 'utf8');
    assert.match(worker, /badge\?\.pump\(\)/, 'the tray thread pumps the badge on every poll');
  }
);
test('the status badge keeps its 96-DPI size at every display scale; only the stretching is gone', () => {
  const { metrics } = require('../src/pc/windows-badge-native.cjs');
  // The sizes the badge has always had at 96 DPI: 12 px text, 8 px side padding, at least 20 px high, 18 px right and
  // 22 px below the pointer, 8 px gap when flipped.
  assert.deepEqual(metrics(1, { cx: 69, cy: 15 }), { font: 12, w: 85, h: 21, right: 18, below: 22, gap: 8 });
  // At 125% the badge is as large as Windows' stretched 96-DPI badge was (85 x 21 -> 106 x 26), with 15 px text.
  assert.deepEqual(metrics(1.25, { cx: 69, cy: 15 }), { font: 15, w: 106, h: 26, right: 23, below: 28, gap: 10 });
  assert.deepEqual(metrics(2, { cx: 237, cy: 15 }), { font: 24, w: 506, h: 42, right: 36, below: 44, gap: 16 });
});
test(
  'the status badge is drawn at the screen DPI with the size its 96-DPI measure gives',
  { skip: process.platform !== 'win32' },
  t => {
    const { Badge, metrics } = require('../src/pc/windows-badge-native.cjs');
    const badge = new Badge();
    t.after(() => badge.close());
    badge.set({ name: 'recording' });
    assert.equal(typeof badge.dpiAware, 'boolean');
    assert.ok(badge.scale >= 1);
    const at96 = metrics(1, { cx: 0, cy: 0 });
    assert.ok(badge.w > at96.w && badge.h >= Math.round(20 * badge.scale), 'sized for the label at the screen scale');
    badge.set({ name: 'failed', reason: 'No speech was recognized' });
    assert.ok(badge.w > 200 * badge.scale, 'a longer label gets a wider badge');
  }
);
test(
  'tray receives direct shell callbacks and posted callbacks through the same window procedure',
  { skip: process.platform !== 'win32' },
  t => {
    const k = require('koffi'),
      u = k.load('user32.dll');
    const send = u.func('intptr_t __stdcall SendMessageW(void *window, uint32 message, uintptr_t wp, intptr_t lp)');
    const post = u.func('int __stdcall PostMessageW(void *window, uint32 message, uintptr_t wp, intptr_t lp)');
    const { NativeTray, CALLBACK_MESSAGE } = require('../src/pc/windows-tray-native.cjs');
    const errors = [];
    let opens = 0;
    const tray = new NativeTray({ requestMenu: () => opens++, onError: text => errors.push(text) });
    t.after(() => tray.close());
    send(tray.window, CALLBACK_MESSAGE, 1, 0x205);
    assert.equal(opens, 1, 'right-click sent directly to WndProc must reach the menu handler');
    assert.equal(post(tray.window, CALLBACK_MESSAGE, 1, 0x202), 1);
    tray.pump();
    assert.equal(opens, 2, 'posted left-click must use the same menu handler');
    send(tray.window, CALLBACK_MESSAGE, 1, 0x7b);
    assert.equal(opens, 3);
    send(tray.window, CALLBACK_MESSAGE, 1, 0x200);
    assert.equal(opens, 3, 'hover must not open the menu');
    tray.update({
      models: 'loaded',
      readMode: 'off',
      paused: true,
      hotkeys: { arm: 'Ctrl+Shift+9', capture: 'Ctrl+Shift+8', disarm: 'Ctrl+Shift+6', talkback: 'Ctrl+Shift+T' },
      hotkeysUnavailable: ['Ctrl+Shift+9']
    });
    const menu = tray.buildMenu();
    const count = u.func('int __stdcall GetMenuItemCount(void *menu)'),
      state = u.func('uint32 __stdcall GetMenuState(void *menu, uint32 id, uint32 flags)'),
      subMenu = u.func('void * __stdcall GetSubMenu(void *menu, int pos)'),
      destroy = u.func('int __stdcall DestroyMenu(void *menu)');
    const text = u.func(
        'int __stdcall GetMenuStringW(void *menu, uint32 item, _Out_ uint16 *buffer, int max, uint32 flags)'
      ),
      label = (m, i) => {
        const b = new Uint16Array(128);
        const n = text(m, i, b, 128, 0x400);
        return String.fromCharCode(...b.slice(0, n));
      };
    const labels = m => Array.from({ length: count(m) }, (_, i) => label(m, i));
    try {
      assert.deepEqual(labels(menu), [
        'Confab: models loaded / paused',
        '',
        'Read-aloud (Off)',
        'Shortcuts (paused)',
        'Status badge near pointer',
        '',
        'Language (English)',
        'Custom words…',
        'Prompt mode (Off)…',
        'Connect agents…',
        'Diagnose…',
        'Updates',
        '',
        'Restart Confab',
        'Uninstall Confab…',
        'Quit Confab'
      ]);
      const readSub = subMenu(menu, 2),
        shortSub = subMenu(menu, 3),
        langSub = subMenu(menu, 6),
        updSub = subMenu(menu, 11);
      assert.deepEqual(labels(langSub), ['English', 'Portuguese', '', 'Manage languages…']);
      assert.equal(state(langSub, 300, 0) & 8, 8, 'English is checked by default');
      assert.equal(state(langSub, 300, 0) & 0x200, 0x200, 'installed languages are radio items');
      assert.deepEqual(labels(readSub), [
        'Talk-back only',
        'Off',
        '',
        'Read full reply',
        'Speaker mode (prevent echo)',
        'Replay last reply',
        'Resume stopped reply',
        '',
        'Voice (LJ Speech)…',
        'Speed (1×)'
      ]);
      assert.equal(state(readSub, 18, 0) & 3, 0, 'Voice dialog item is enabled');
      const speedSub = subMenu(readSub, 9);
      assert.deepEqual(labels(speedSub), ['0.5×', '0.75×', '1×', '1.25×', '1.5×', '1.75×', '2×']);
      assert.equal(state(speedSub, 202, 0) & 8, 8, 'default speed 1x is checked');
      assert.equal(state(speedSub, 202, 0) & 0x200, 0x200, 'speeds are radio items');
      assert.deepEqual(labels(shortSub), [
        'Dictate: Ctrl+Shift+8',
        'Talk-back: Ctrl+Shift+T',
        'Cancel / Resume: Ctrl+Shift+6',
        'Arm text box: Ctrl+Shift+9 (in use elsewhere)',
        '',
        'Pause hotkeys',
        'Mute voice mode (tap Ctrl+Shift)'
      ]);
      assert.deepEqual(labels(updSub), [
        'Restart to update',
        'Check for updates…',
        '',
        'Check for updates automatically'
      ]);
      assert.equal(state(menu, 17, 0) & 3, 0, 'Custom words is enabled');
      assert.equal(state(menu, 13, 0) & 1, 1, 'Restart to update is greyed out when up to date');
      assert.equal(state(menu, 15, 0) & 3, 0, 'Check for updates is enabled');
      assert.equal(state(menu, 14, 0) & 1, 1, 'Mute is greyed out when voice mode is off');
      assert.equal(state(menu, 14, 0) & 8, 0, 'and not ticked');
      assert.equal(state(menu, 7, 0) & 8, 8, 'status badge is on by default');
      assert.equal(state(menu, 12, 0) & 8, 8, 'automatic update check is on by default');
      assert.equal(state(menu, 11, 0) & 8, 0, 'full reply is off by default');
      assert.equal(state(menu, 23, 0) & 8, 0, 'speaker mode is off by default');
      assert.equal(state(menu, 5, 0), 0xffffffff, 'no All replies item');
      assert.equal(state(menu, 4, 0) & 8, 0);
      assert.equal(state(menu, 6, 0) & 8, 8, 'Off is checked');
      assert.equal(state(menu, 6, 0) & 0x200, 0x200, 'modes are radio items');
      assert.equal(state(menu, 2, 0) & 8, 8);
      assert.equal(state(menu, 16, 0) & 3, 0, 'Restart Confab is enabled');
      assert.equal(state(menu, 3, 0) & 3, 0);
    } finally {
      destroy(menu);
    }
    tray.update({
      models: 'loaded',
      readMode: 'talkback',
      fullReply: true,
      speakerMode: true,
      tts: { voice: 'cori', sid: 0, speed: 1.5, silenceScale: 0.2 },
      checkUpdates: false,
      updateAvailable: { version: '0.9.0', url: 'https://github.com/SwapnilAKale/Confab/releases/tag/v0.9.0' }
    });
    const full = tray.buildMenu();
    try {
      assert.equal(label(full, 2), 'Read-aloud (Talk-back)');
      const readFull = subMenu(full, 2);
      assert.equal(label(readFull, 8), 'Voice (Cori)…');
      assert.equal(label(readFull, 9), 'Speed (1.5×)');
      assert.equal(state(subMenu(readFull, 9), 204, 0) & 8, 8, 'selected speed 1.5x is checked');
      assert.equal(label(full, 11), 'Updates (v0.9.0 available)');
      assert.equal(label(subMenu(full, 11), 0), 'Restart to update (v0.9.0)');
      assert.equal(state(full, 11, 0) & 8, 8, 'full reply is checked when on');
      assert.equal(state(full, 23, 0) & 8, 8, 'speaker mode is checked when on');
      assert.equal(state(full, 12, 0) & 8, 0, 'automatic update check is unchecked when off');
      assert.equal(state(full, 13, 0) & 3, 0, 'Restart to update is enabled when an update is available');
    } finally {
      destroy(full);
    }
    tray.update({
      models: 'loaded',
      readMode: 'talkback',
      updating: true,
      checkingUpdate: true,
      updateAvailable: { version: '0.9.0', url: 'https://github.com/SwapnilAKale/Confab/releases/tag/v0.9.0' }
    });
    const busy = tray.buildMenu();
    try {
      assert.equal(label(busy, 11), 'Updates (updating to v0.9.0…)');
      assert.equal(label(subMenu(busy, 11), 0), 'Updating to v0.9.0…');
      assert.equal(state(busy, 13, 0) & 1, 1, 'Restart to update is disabled while updating');
      assert.equal(state(busy, 15, 0) & 1, 1, 'Check for updates is disabled while checking');
      assert.equal(state(busy, 16, 0) & 1, 1, 'Restart Confab is disabled while updating');
    } finally {
      destroy(busy);
    }
    assert.deepEqual(errors, []);
    tray.close();
    tray.close();
  }
);
test(
  'tray worker owns and disposes the registered callback safely',
  { skip: process.platform !== 'win32' },
  async () => {
    const { WindowsTray } = require('../src/pc/windows-tray.cjs');
    const tray = new WindowsTray();
    await tray.ready;
    tray.update({ models: 'unloaded', paused: false, readAloud: true });
    await new Promise(r => setTimeout(r, 100));
    await tray.close();
  }
);
test(
  'every tray menu item has its own id, and each toggle runs the action its label names',
  { skip: process.platform !== 'win32' },
  t => {
    const k = require('koffi'),
      u = k.load('user32.dll');
    const count = u.func('int __stdcall GetMenuItemCount(void *menu)'),
      itemId = u.func('uint32 __stdcall GetMenuItemID(void *menu, int pos)'),
      subMenu = u.func('void * __stdcall GetSubMenu(void *menu, int pos)'),
      destroy = u.func('int __stdcall DestroyMenu(void *menu)'),
      text = u.func(
        'int __stdcall GetMenuStringW(void *menu, uint32 item, _Out_ uint16 *buffer, int max, uint32 flags)'
      );
    const { NativeTray, actionForMenuId } = require('../src/pc/windows-tray-native.cjs');
    const tray = new NativeTray({ requestMenu() {}, onError() {} });
    t.after(() => tray.close());
    // Every optional item switched on, so the menu is as full as it gets.
    tray.update({
      models: 'loaded',
      readMode: 'talkback',
      fullReply: true,
      speakerMode: true,
      cameraMode: true,
      cameraPreview: true,
      hasLastReply: true,
      canResumeReply: true,
      voice: { on: true, muted: false },
      version: '1.0.1',
      hotkeys: { capture: 'Ctrl+Shift+8', disarm: 'Ctrl+Shift+0', talkback: 'Ctrl+Shift+7', voice: 'Ctrl+Shift+6' },
      updateAvailable: { version: '9.9.9', url: 'https://github.com/SwapnilAKale/Confab/releases/tag/v9.9.9' }
    });
    const menu = tray.buildMenu();
    try {
      const items = [];
      const walk = m => {
        for (let i = 0; i < count(m); i++) {
          const sub = subMenu(m, i);
          if (sub) {
            walk(sub);
            continue;
          }
          const b = new Uint16Array(128),
            n = text(m, i, b, 128, 0x400);
          // Separators and information lines share id 0 and do nothing when clicked.
          if (itemId(m, i)) items.push({ id: itemId(m, i), label: String.fromCharCode(...b.slice(0, n)) });
        }
      };
      walk(menu);
      const seen = new Map();
      for (const { id, label } of items) {
        assert.equal(seen.has(id), false, `"${label}" and "${seen.get(id)}" share menu id ${id}`);
        seen.set(id, label);
        assert.notEqual(actionForMenuId(id), null, `"${label}" (id ${id}) has an action`);
      }
      const action = label => actionForMenuId(items.find(item => item.label === label)?.id);
      assert.equal(action('Speaker mode (prevent echo)'), 'speakerMode');
      assert.equal(action('Camera mode'), 'cameraMode');
      assert.equal(action('Camera preview'), 'cameraPreview');
      assert.equal(action('Read full reply'), 'fullReply');
      assert.equal(action('Status badge near pointer'), 'badge');
    } finally {
      destroy(menu);
    }
  }
);
