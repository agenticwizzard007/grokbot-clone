/**
 * One input behaviour for every text field: no focus box on click or tap, a soft neutral
 * pulse on the field while keys are typed (fading shortly after typing stops), and a subtle
 * neutral ring only when focus arrived from the keyboard. Styles live in styles/inputs.css.
 */
const TEXT_TYPES = new Set(['', 'text', 'search', 'email', 'password', 'url', 'tel', 'number']);
export const TYPING_IDLE_MS = 900;
const FADE_MS = 400;

export function isTextField(el: EventTarget | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLInputElement) return TEXT_TYPES.has((el.getAttribute('type') ?? '').toLowerCase());
  return el.isContentEditable;
}

const visible = (style: CSSStyleDeclaration) => {
  const border = ['Top', 'Right', 'Bottom', 'Left'].some(side => parseFloat(style.getPropertyValue(`border-${side.toLowerCase()}-width`)) > 0
    && !/rgba\(.*,\s*0\)$|transparent/.test(style.getPropertyValue(`border-${side.toLowerCase()}-color`)));
  const background = !/rgba\(0, 0, 0, 0\)|transparent/.test(style.backgroundColor);
  return border || background;
};

/** The box the user sees as the field: the input itself, or its bordered wrapper (search pill, composer). */
export function fieldBox(el: HTMLElement): HTMLElement {
  if (visible(getComputedStyle(el))) return el;
  let node = el.parentElement;
  for (let depth = 0; node && depth < 4; depth++, node = node.parentElement) {
    if (node === document.body) break;
    // Only a wrapper that holds this one field, never a whole form or card.
    // File pickers and other non-text controls (for example the composer's attachment input) do not count.
    if ([...node.querySelectorAll('input, textarea, [contenteditable="true"]')].filter(isTextField).length > 1) break;
    if (visible(getComputedStyle(node))) return node;
  }
  return el;
}

let modality: 'keyboard' | 'pointer' = 'pointer';
let installed = false;
const timers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
const boxes = new WeakMap<HTMLElement, HTMLElement>();
const boxFor = (el: HTMLElement) => { let box = boxes.get(el); if (!box || !box.contains(el)) { box = fieldBox(el); boxes.set(el, box); } return box; };

function pulse(el: HTMLElement) {
  const box = boxFor(el);
  box.setAttribute('data-typing', 'active');
  clearTimeout(timers.get(box));
  timers.set(box, setTimeout(() => {
    box.setAttribute('data-typing', 'fading');
    timers.set(box, setTimeout(() => box.removeAttribute('data-typing'), FADE_MS));
  }, TYPING_IDLE_MS));
}

export function installTypingPulse(doc: Document = document) {
  if (installed) return;
  installed = true;
  doc.addEventListener('keydown', e => { if (!e.metaKey && !e.ctrlKey && !e.altKey && ['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Escape', 'Enter', ' '].includes(e.key)) modality = 'keyboard'; }, true);
  doc.addEventListener('pointerdown', () => { modality = 'pointer'; }, true);
  doc.addEventListener('focusin', e => {
    if (!isTextField(e.target)) return;
    const box = boxFor(e.target);
    if (modality === 'keyboard') box.setAttribute('data-keyboard-focus', ''); else box.removeAttribute('data-keyboard-focus');
  }, true);
  doc.addEventListener('focusout', e => {
    if (!isTextField(e.target)) return;
    const box = boxFor(e.target);
    box.removeAttribute('data-keyboard-focus');
  }, true);
  doc.addEventListener('input', e => { if (isTextField(e.target)) pulse(e.target); }, true);
}
