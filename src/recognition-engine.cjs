// Speech recognition: Parakeet TDT 0.6B int8 (v2 English-only or v3 multilingual European).
const { variants, createParakeet } = require('./parakeet.cjs');
const DEFAULT_VARIANT = 'tdt-v2';
function resolveVariant(variant = process.env.CONFAB_ASR) {
  return typeof variant === 'string' && variants[variant] ? variant : DEFAULT_VARIANT;
}
function infoFor(variant = DEFAULT_VARIANT) {
  const id = resolveVariant(variant);
  return {
    id,
    language: id === 'tdt-v3' ? 'multi' : 'en',
    provider: 'cpu',
    directory: variants[id].directory,
    name: 'Parakeet ' + id + ' int8'
  };
}
const info = infoFor(DEFAULT_VARIANT);
function createRecognizer(root, options = {}) {
  const id = resolveVariant(options?.variant);
  return createParakeet(root, id, options);
}
module.exports = { createRecognizer, info, infoFor, resolveVariant };
