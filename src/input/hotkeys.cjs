'use strict';
// Any change to a shortcut here or in its handlers must update the Hotkeys table at the top of
// docs/DEVELOPER_GUIDE.md.
const DEFAULT_HOTKEYS = Object.freeze({ arm: 'Ctrl+Shift+9', capture: 'Ctrl+Shift+8', disarm: 'Ctrl+Shift+0' });
// Resident key set: talk-back (id 4), voice mode (id 5), and optional prompt mode (id 6) sit after the
// base three so ids 1-3 never shift. The active default keys sit together: voice mode 6, talk-back 7,
// dictate 8, Cancel / Resume 0. Arm and Prompt mode are off by default; enabling Prompt mode in the tray
// turns on Ctrl+Shift+9 (or Ctrl+Shift+5 if arm already uses Ctrl+Shift+9). Set "disarm": "off" to disable 0.
const DEFAULT_TALKBACK = 'Ctrl+Shift+7',
  DEFAULT_VOICE = 'Ctrl+Shift+6',
  DEFAULT_PROMPT = 'Ctrl+Shift+9',
  RESIDENT_DISARM = 'Ctrl+Shift+0',
  RESIDENT_ARM = 'off',
  RESIDENT_PROMPT = 'off';
function parseHotkeys(overrides = {}, { talkback = false, prompt = false } = {}) {
  const promptDefault = prompt
    ? overrides?.arm === DEFAULT_PROMPT
      ? 'Ctrl+Shift+5'
      : DEFAULT_PROMPT
    : RESIDENT_PROMPT;
  const defaults = talkback
    ? {
        ...DEFAULT_HOTKEYS,
        arm: RESIDENT_ARM,
        disarm: RESIDENT_DISARM,
        talkback: DEFAULT_TALKBACK,
        voice: DEFAULT_VOICE,
        prompt: promptDefault
      }
    : DEFAULT_HOTKEYS;
  if (
    !overrides ||
    typeof overrides !== 'object' ||
    Array.isArray(overrides) ||
    Object.keys(overrides).some(key => !(key in defaults))
  )
    throw Error(
      'Hotkeys must specify ' +
        Object.keys(defaults)
          .join(', ')
          .replace(/, ([^,]+)$/, ' or $1') +
        '.'
    );
  const result = {};
  for (const action of Object.keys(defaults)) {
    const value = overrides[action] ?? defaults[action];
    if (value === 'off' && (action === 'arm' || action === 'voice' || action === 'disarm' || action === 'prompt')) {
      result[action] = { label: null, off: true, vk: 0, modifiers: 0 };
      continue;
    }
    const match = typeof value === 'string' && /^Ctrl\+Shift\+([A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space)$/i.exec(value);
    if (!match) throw Error('Use Ctrl+Shift plus a letter, number, function key or Space.');
    const key = match[1].toUpperCase();
    const vk = key === 'SPACE' ? 0x20 : key.length === 1 ? key.charCodeAt(0) : 0x6f + Number(key.slice(1));
    result[action] = { label: 'Ctrl+Shift+' + (key === 'SPACE' ? 'Space' : key), vk, modifiers: 0x4006 };
  }
  const on = Object.values(result).filter(item => !item.off);
  if (new Set(on.map(item => item.vk)).size !== on.length)
    throw Error('Choose a different shortcut for each dictation action.');
  return result;
}
module.exports = {
  DEFAULT_HOTKEYS,
  DEFAULT_TALKBACK,
  DEFAULT_VOICE,
  DEFAULT_PROMPT,
  RESIDENT_DISARM,
  RESIDENT_ARM,
  RESIDENT_PROMPT,
  parseHotkeys
};
