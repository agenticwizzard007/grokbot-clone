/**
 * Marks the document once the self-hosted Inter and Instrument Sans faces are
 * loaded. Until then base.css adds metric-matched local fallbacks to the font
 * stacks, so text that paints before a web font arrives keeps its line boxes
 * and wrapping when the font swaps in. Starting the loads here also fetches the
 * weights that were not preloaded (Inter 500) without waiting for a lazy page.
 * A failed download keeps the matched fallback for this page view.
 */
const FACES = ['400 1em Inter', '500 1em Inter', '600 1em Inter', '600 1em "Instrument Sans"'];

export function markFontsReady(root: HTMLElement = document.documentElement) {
  if (root.hasAttribute('data-fonts-ready')) return;
  if (!document.fonts?.load) { root.setAttribute('data-fonts-ready', ''); return; }
  void Promise.all(FACES.map(face => document.fonts.load(face)))
    .then(faces => { if (faces.every(list => list.length)) root.setAttribute('data-fonts-ready', ''); })
    .catch(() => {});
}
