// Loads the QCF v2 per-page mushaf glyph fonts on demand and caches them on
// document.fonts. Shared by the Mushaf page view and the glyph-rendered ayah
// list, so both draw the official King Fahd glyphs (correct tajwīd marks).

import { mushafFontUrl } from './api'

// Load a FontFace but give up after `ms` so a stalled request can be retried
// (FontFace.load() has no built-in timeout and can hang on a flaky network).
function loadWithTimeout(face, ms) {
  return Promise.race([
    face.load(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('font-timeout')), ms)),
  ])
}

// Ensure the QCF page font is loaded, retrying a few times with backoff. The
// page fonts come from a CDN, so a transient failure must not permanently drop
// the page to the (lesser) Uthmani-text fallback — it just retries.
export async function ensurePageFont(page, attempts = 3) {
  const family = `qcf2p${page}`
  if ([...document.fonts].some((f) => f.family === family)) return family
  let lastErr
  for (let i = 0; i < attempts; i++) {
    try {
      const face = new FontFace(family, `url(${mushafFontUrl(page)})`, { display: 'swap' })
      await loadWithTimeout(face, 8000)
      document.fonts.add(face)
      return family
    } catch (e) {
      lastErr = e
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, 400 * (i + 1)))
    }
  }
  throw lastErr
}
