'use strict';
const k = require('koffi');
const u = k.load('user32.dll'),
  shell = k.load('shell32.dll'),
  kernel = k.load('kernel32.dll');
const point = k.struct({ x: 'int32', y: 'int32' });
const message = k.struct({
  hwnd: 'void *',
  message: 'uint32',
  wParam: 'uintptr_t',
  lParam: 'intptr_t',
  time: 'uint32',
  pt: point,
  lPrivate: 'uint32'
});
const guid = k.struct({ a: 'uint32', b: 'uint16', c: 'uint16', d: k.array('uint8', 8) });
const iconData = k.struct({
  size: 'uint32',
  window: 'void *',
  id: 'uint32',
  flags: 'uint32',
  message: 'uint32',
  icon: 'void *',
  tip: k.array('uint16', 128),
  state: 'uint32',
  mask: 'uint32',
  info: k.array('uint16', 256),
  timeout: 'uint32',
  title: k.array('uint16', 64),
  infoFlags: 'uint32',
  guid,
  hBalloonIcon: 'void *'
});
const windowProc = k.proto(
  'intptr_t __stdcall ConfabTrayWindowProc(void *window, uint32 message, uintptr_t wp, intptr_t lp)'
);
const windowClass = k.struct({
  size: 'uint32',
  style: 'uint32',
  proc: k.pointer(windowProc),
  classExtra: 'int32',
  windowExtra: 'int32',
  instance: 'void *',
  icon: 'void *',
  cursor: 'void *',
  background: 'void *',
  menu: 'str16',
  name: 'str16',
  smallIcon: 'void *'
});
const fn = {
  register: u.func('__stdcall', 'RegisterClassExW', 'uint16', [k.pointer(windowClass)]),
  unregister: u.func('int __stdcall UnregisterClassW(str16 name, void *instance)'),
  create: u.func(
    'void * __stdcall CreateWindowExW(uint32 ex, str16 cls, str16 name, uint32 style, int x, int y, int w, int h, void *parent, void *menu, void *instance, void *param)'
  ),
  destroy: u.func('int __stdcall DestroyWindow(void *window)'),
  defaultProc: u.func('intptr_t __stdcall DefWindowProcW(void *window, uint32 message, uintptr_t wp, intptr_t lp)'),
  module: kernel.func('void * __stdcall GetModuleHandleW(str16 name)'),
  load: u.func('void * __stdcall LoadIconW(void *instance, uintptr_t name)'),
  loadImage: u.func(
    'void * __stdcall LoadImageW(void *instance, str16 name, uint32 type, int cx, int cy, uint32 flags)'
  ),
  destroyIcon: u.func('int __stdcall DestroyIcon(void *icon)'),
  systemDpi: u.func('uint32 __stdcall GetDpiForSystem()'),
  notify: shell.func('__stdcall', 'Shell_NotifyIconW', 'int', ['uint32', k.pointer(iconData)]),
  peek: u.func('__stdcall', 'PeekMessageW', 'int', [k.out(k.pointer(message)), 'void *', 'uint32', 'uint32', 'uint32']),
  dispatch: u.func('__stdcall', 'DispatchMessageW', 'intptr_t', [k.pointer(message)]),
  popup: u.func('void * __stdcall CreatePopupMenu()'),
  append: u.func('int __stdcall AppendMenuW(void *menu, uint32 flags, uintptr_t id, str16 text)'),
  appendSubmenu: u.func('int __stdcall AppendMenuW(void *menu, uint32 flags, void *submenu, str16 text)'),
  destroyMenu: u.func('int __stdcall DestroyMenu(void *menu)'),
  cursor: u.func('__stdcall', 'GetCursorPos', 'int', [k.out(k.pointer(point))]),
  foreground: u.func('int __stdcall SetForegroundWindow(void *window)'),
  track: u.func(
    'int __stdcall TrackPopupMenu(void *menu, uint32 flags, int x, int y, int reserved, void *owner, void *rect)'
  ),
  post: u.func('int __stdcall PostMessageW(void *window, uint32 msg, uintptr_t wp, intptr_t lp)'),
  regMessage: u.func('uint32 __stdcall RegisterWindowMessageW(str16 name)')
};
const CALLBACK_MESSAGE = 0x8001;
const clicks = new Set([0x205, 0x202, 0x7b, 0x400, 0x401]);
const ICON_FILE = require('node:path').join(__dirname, '..', '..', 'assets', 'app.ico');
// The app icon at the tray's size for this display scaling (16 px at 100%), or Windows' information icon if the
// file cannot be loaded. Returns [icon, ownedByUs].
function trayIcon() {
  let size = 16;
  try {
    size = Math.round((16 * fn.systemDpi()) / 96) || 16;
  } catch {}
  try {
    const icon = fn.loadImage(null, ICON_FILE, 1, size, size, 0x10);
    if (icon) return [icon, true];
  } catch {}
  return [fn.load(null, 32516), false];
}
const wide = (text, n) =>
  Array.from({ length: n }, (_, i) => (i < Math.min(text.length, n - 1) ? text.charCodeAt(i) : 0));
// Read-aloud modes as radio items: menu id, mode, label.
const MODES = [
  [4, 'talkback', 'Talk-back only'],
  [6, 'off', 'Off']
];
const ttsSettings = require('../tts-settings.cjs');
const promptSettings = require('../prompt-settings.cjs');
const languageSettings = require('../language-settings.cjs');
const SPEED_ITEMS = ttsSettings.SPEEDS.map((speed, i) => ({
  menuId: 200 + i,
  speed,
  label: ttsSettings.speedLabel(speed)
}));
const LANGUAGE_ITEMS = languageSettings.LANGUAGES.map((lang, i) => ({
  menuId: 300 + i,
  id: lang.id,
  label: lang.name,
  optional: lang.optional
}));
const MENU_ACTIONS = Object.freeze({
  2: 'pause',
  3: 'quit',
  7: 'badge',
  8: 'agents',
  9: 'diagnose',
  10: 'uninstall',
  11: 'fullReply',
  12: 'checkUpdates',
  13: 'installUpdate',
  14: 'mute',
  15: 'checkNow',
  16: 'restart',
  17: 'vocabulary',
  18: 'voice',
  19: 'prompt',
  20: 'replayLast',
  22: 'resumeLast',
  23: 'speakerMode',
  24: 'cameraMode',
  25: 'cameraPreview',
  28: 'language',
  ...Object.fromEntries(MODES.map(([id, mode]) => [id, 'mode:' + mode])),
  ...Object.fromEntries(SPEED_ITEMS.map(s => [s.menuId, 'speed:' + s.speed])),
  ...Object.fromEntries(LANGUAGE_ITEMS.map(l => [l.menuId, 'language:' + l.id]))
});
function actionForMenuId(id) {
  return MENU_ACTIONS[id] || null;
}
// Actions that open a separate dialog, restart, uninstall, or exit should let the tray menu close.
// All toggles, modes, speeds, and controls keep the tray menu open so multiple changes can be made at once.
const CLOSE_MENU_ACTIONS = new Set([
  'quit',
  'restart',
  'uninstall',
  'installUpdate',
  'vocabulary',
  'agents',
  'diagnose',
  'voice',
  'prompt',
  'language',
  'checkNow'
]);
function shouldKeepMenuOpen(action) {
  return !!action && !CLOSE_MENU_ACTIONS.has(action) && !action.startsWith('language:');
}
function languageEntries(currentLanguage, installedMap) {
  const active = languageSettings.resolve(currentLanguage);
  return [
    ...LANGUAGE_ITEMS.map(l => {
      const missing = installedMap && installedMap[l.id] === false;
      const flags = missing ? 0 : 0x200 | (active === l.id ? 8 : 0);
      return [flags, l.menuId, missing ? l.label + ' (download…)' : l.label];
    }),
    [0x800, 0, null],
    [0, 28, 'Manage languages…']
  ];
}
function speedEntries(currentSpeed) {
  return SPEED_ITEMS.map(s => [0x200 | (Math.abs(currentSpeed - s.speed) < 0.001 ? 8 : 0), s.menuId, s.label]);
}
// Informational rows for the registered shortcuts, from the service's live key set (custom keys included).
const HOTKEY_ROWS = [
  ['capture', 'Dictate'],
  ['talkback', 'Talk-back'],
  ['voice', 'Voice mode'],
  ['prompt', 'Prompt mode'],
  ['disarm', 'Cancel / Resume'],
  ['arm', 'Arm text box']
];
function hotkeyRows(state) {
  const keys = state.hotkeys || {},
    missing = state.hotkeysUnavailable || [];
  return HOTKEY_ROWS.filter(([action]) => keys[action]).map(([action, name]) => [
    2,
    0,
    name + ': ' + keys[action] + (missing.includes(keys[action]) ? ' (in use elsewhere)' : '')
  ]);
}
class NativeTray {
  constructor({ onAction = () => {}, onError = () => {}, requestMenu } = {}) {
    Object.assign(this, { onAction, onError });
    this.state = { readMode: 'talkback', paused: false, models: 'unloaded' };
    this.actionSeq = 0;
    this.pendingReopen = null;
    this.className = 'ConfabTray-' + process.pid + '-' + require('node:crypto').randomUUID();
    this.instance = fn.module(null);
    this.taskbarCreated = fn.regMessage('TaskbarCreated');
    this.requestMenu =
      requestMenu ||
      (() => {
        // Return from the shell callback before entering the popup's modal message loop.
        if (this.menuScheduled || this.menuOpen || this.closed) return;
        this.pendingReopen = null;
        this.menuScheduled = true;
        setImmediate(() => {
          this.menuScheduled = false;
          if (!this.closed) this.menu();
        });
      });
    this.callback = k.register((window, msg, wp, lp) => {
      try {
        // Sent messages bypass the queue. Posted messages arrive here through DispatchMessage.
        if (msg === CALLBACK_MESSAGE) {
          if (!this.closed && clicks.has(Number(lp) & 0xffff)) this.requestMenu();
          return 0;
        }
        if (msg === this.taskbarCreated && this.data && !this.closed) {
          this.add();
          return 0;
        }
      } catch (error) {
        this.onError(error.message);
      }
      return fn.defaultProc(window, msg, wp, lp);
    }, k.pointer(windowProc));
    try {
      this.atom = fn.register({
        size: k.sizeof(windowClass),
        style: 0,
        proc: this.callback,
        classExtra: 0,
        windowExtra: 0,
        instance: this.instance,
        icon: null,
        cursor: null,
        background: null,
        menu: null,
        name: this.className,
        smallIcon: null
      });
      if (!this.atom) throw Error('Could not register the Confab tray window.');
      this.window = fn.create(0x80, this.className, 'Confab tray', 0, 0, 0, 0, 0, null, null, this.instance, null);
      if (!this.window) throw Error('Could not create the Confab tray owner.');
      const [icon, owned] = trayIcon();
      if (owned) this.icon = icon;
      this.data = {
        size: k.sizeof(iconData),
        window: this.window,
        id: 1,
        flags: 7,
        message: CALLBACK_MESSAGE,
        icon,
        tip: wide('Confab - models unloaded', 128),
        state: 0,
        mask: 0,
        info: wide('', 256),
        timeout: 10000,
        title: wide('Confab', 64),
        infoFlags: 2,
        guid: { a: 0, b: 0, c: 0, d: Array(8).fill(0) },
        hBalloonIcon: null
      };
      this.add();
    } catch (error) {
      this.close();
      throw error;
    }
  }
  add() {
    if (!fn.notify(0, this.data)) throw Error('Windows could not add the Confab tray icon.');
  }
  pump() {
    let msg = {};
    while (fn.peek(msg, this.window, 0, 0, 1)) {
      fn.dispatch(msg);
      msg = {};
    }
  }
  update(state) {
    if (this.closed) return;
    this.state = state;
    const updateTip =
      state.updating && state.updateAvailable?.version
        ? ' - updating to v' + state.updateAvailable.version
        : state.updateAvailable?.version
          ? ' - v' + state.updateAvailable.version + ' available'
          : '';
    this.data.tip = wide('Confab - models ' + state.models + (state.paused ? ' - paused' : '') + updateTip, 128);
    fn.notify(1, { ...this.data, flags: 4 });
  }
  failure(text) {
    if (this.closed) return false;
    return !!fn.notify(1, { ...this.data, flags: 16, info: wide(text, 256) });
  }
  info(text) {
    if (this.closed) return false;
    return !!fn.notify(1, { ...this.data, flags: 16, infoFlags: 1, info: wide(text, 256) });
  }
  buildSubmenu(entries) {
    const sub = fn.popup();
    if (!sub) throw Error('Could not create a Confab submenu.');
    const unattached = [];
    try {
      for (const entry of entries) {
        if (Array.isArray(entry)) {
          const [flags, id, text] = entry;
          if (!fn.append(sub, flags, id, text)) throw Error('Could not populate a Confab submenu.');
        } else if (entry && entry.submenu) {
          const child = this.buildSubmenu(entry.items);
          unattached.push(child);
          if (!fn.appendSubmenu(sub, 0x10, child, entry.submenu)) throw Error('Could not attach a Confab submenu.');
          unattached.pop();
        }
      }
      return sub;
    } catch (error) {
      for (const child of unattached) fn.destroyMenu(child);
      fn.destroyMenu(sub);
      throw error;
    }
  }
  buildMenu() {
    const menu = fn.popup();
    if (!menu) throw Error('Could not create the Confab menu.');
    const unattached = [];
    const addSubmenu = (label, entries) => {
      const sub = this.buildSubmenu(entries);
      unattached.push(sub);
      if (!fn.appendSubmenu(menu, 0x10, sub, label)) throw Error('Could not attach a Confab submenu.');
      unattached.pop();
    };
    const addItems = entries => {
      for (const [flags, id, text] of entries)
        if (!fn.append(menu, flags, id, text)) throw Error('Could not populate the Confab menu.');
    };
    try {
      const rows = hotkeyRows(this.state);
      const tts = ttsSettings.resolve(this.state.tts);
      const readLabel = 'Read-aloud (' + (this.state.readMode === 'off' ? 'Off' : 'Talk-back') + ')';
      const voiceLabel = 'Voice (' + ttsSettings.voiceName(tts.voice) + ')…';
      const speedLabel = 'Speed (' + ttsSettings.speedLabel(tts.speed) + ')';
      const shortcutsLabel = this.state.paused
        ? 'Shortcuts (paused)'
        : this.state.voice?.on
          ? this.state.voice.muted
            ? 'Shortcuts (voice muted)'
            : 'Shortcuts (voice on)'
          : 'Shortcuts';
      const updatesLabel =
        this.state.updating && this.state.updateAvailable?.version
          ? 'Updates (updating to v' + this.state.updateAvailable.version + '…)'
          : this.state.updateAvailable?.version
            ? 'Updates (v' + this.state.updateAvailable.version + ' available)'
            : 'Updates';
      const updateRow =
        this.state.updating && this.state.updateAvailable?.version
          ? [1, 13, 'Updating to v' + this.state.updateAvailable.version + '…']
          : this.state.updateAvailable?.version
            ? [0, 13, 'Restart to update (v' + this.state.updateAvailable.version + ')']
            : [1, 13, 'Restart to update'];
      const checkNowRow = [
        this.state.checkingUpdate || this.state.updating ? 1 : 0,
        15,
        this.state.checkingUpdate ? 'Checking for updates…' : 'Check for updates…'
      ];
      const promptLabel = 'Prompt mode (' + promptSettings.statusLabel(this.state.prompt) + ')…';
      addItems([
        [2, 0, 'Confab: models ' + this.state.models + (this.state.paused ? ' / paused' : '')],
        [0x800, 0, null]
      ]);
      addSubmenu(readLabel, [
        ...MODES.map(([id, mode, label]) => [0x200 | (this.state.readMode === mode ? 8 : 0), id, label]),
        [0x800, 0, null],
        [this.state.fullReply ? 8 : 0, 11, 'Read full reply'],
        [this.state.speakerMode ? 8 : 0, 23, 'Speaker mode (prevent echo)'],
        [this.state.hasLastReply ? 0 : 1, 20, 'Replay last reply'],
        [this.state.canResumeReply ? 0 : 1, 22, 'Resume stopped reply'],
        [0x800, 0, null],
        [0, 18, voiceLabel],
        { submenu: speedLabel, items: speedEntries(tts.speed) }
      ]);
      addSubmenu(shortcutsLabel, [
        ...rows,
        ...(rows.length ? [[0x800, 0, null]] : []),
        [this.state.paused ? 8 : 0, 2, 'Pause hotkeys'],
        [
          (this.state.voice?.muted ? 8 : 0) | (this.state.voice?.on && !this.state.voice?.muteLocked ? 0 : 1),
          14,
          'Mute voice mode (tap Ctrl+Shift)'
        ]
      ]);
      addItems([
        [this.state.badge === false ? 0 : 8, 7, 'Status badge near pointer'],
        ...('cameraMode' in this.state
          ? [
              [this.state.cameraMode ? 8 : 0, 24, 'Camera mode'],
              ...(this.state.cameraMode ? [[this.state.cameraPreview === false ? 0 : 8, 25, 'Camera preview']] : [])
            ]
          : []),
        [0x800, 0, null]
      ]);
      const language = languageSettings.resolve(this.state.language);
      addSubmenu(
        'Language (' + languageSettings.label(language) + ')',
        languageEntries(language, this.state.languagesInstalled)
      );
      addItems([
        [0, 17, 'Custom words…'],
        [0, 19, promptLabel],
        [0, 8, 'Connect agents…'],
        [0, 9, 'Diagnose…']
      ]);
      addSubmenu(updatesLabel, [
        updateRow,
        checkNowRow,
        [0x800, 0, null],
        [this.state.checkUpdates === false ? 0 : 8, 12, 'Check for updates automatically']
      ]);
      addItems([
        [0x800, 0, null],
        [this.state.updating ? 1 : 0, 16, 'Restart Confab'],
        [0, 10, 'Uninstall Confab…'],
        [0, 3, 'Quit Confab'],
        ...(this.state.version
          ? [
              [0x800, 0, null],
              [2, 0, 'Version: ' + this.state.version]
            ]
          : [])
      ]);
      return menu;
    } catch (error) {
      for (const sub of unattached) fn.destroyMenu(sub);
      fn.destroyMenu(menu);
      throw error;
    }
  }
  menu(pos = null, { reopen = false } = {}) {
    if (this.closed || this.menuOpen) return;
    this.menuOpen = true;
    this.pendingReopen = null;
    let menu;
    try {
      menu = this.buildMenu();
      const p = pos ? { x: pos.x, y: pos.y } : {};
      if (!pos && !fn.cursor(p)) throw Error('Could not position the Confab menu.');
      fn.foreground(this.window);
      // TPM_RETURNCMD | TPM_RIGHTBUTTON (+ TPM_NOANIMATION on reopen so toggles stay open seamlessly).
      const flags = 0x100 | 0x2 | (reopen ? 0x4000 : 0);
      const chosen = fn.track(menu, flags, p.x, p.y, 0, this.window, null);
      fn.post(this.window, 0, 0, 0);
      const action = actionForMenuId(chosen);
      if (action) {
        const seq = ++this.actionSeq;
        if (shouldKeepMenuOpen(action)) {
          this.pendingReopen = { seq, pos: { x: p.x, y: p.y } };
        }
        this.onAction(action, seq);
      }
    } catch (error) {
      this.pendingReopen = null;
      this.onError(error.message);
    } finally {
      if (menu) fn.destroyMenu(menu);
      this.menuOpen = false;
    }
  }
  actionDone(seq) {
    if (this.closed || this.menuOpen || !this.pendingReopen || this.pendingReopen.seq !== seq) return;
    const { pos } = this.pendingReopen;
    this.pendingReopen = null;
    setImmediate(() => {
      if (!this.closed && !this.menuOpen) this.menu(pos, { reopen: true });
    });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.pendingReopen = null;
    if (this.data) fn.notify(2, this.data);
    if (this.icon) fn.destroyIcon(this.icon);
    // Windows can call the procedure during destruction: release it last.
    if (this.window) fn.destroy(this.window);
    if (this.atom) fn.unregister(this.className, this.instance);
    if (this.callback) k.unregister(this.callback);
  }
}
module.exports = {
  NativeTray,
  CALLBACK_MESSAGE,
  hotkeyRows,
  SPEED_ITEMS,
  LANGUAGE_ITEMS,
  actionForMenuId,
  shouldKeepMenuOpen
};
