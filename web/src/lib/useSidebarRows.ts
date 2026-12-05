import { useLayoutEffect, useRef } from 'react';

/**
 * Sidebar scroll area behavior. Rows at the scroll edges stay where they are: a row that is
 * partly visible above the Usage card is still drawn and still opens on the first tap, and
 * nothing moves after the drawer opens. Keyboard or scripted focus brings a partly hidden row
 * fully into view; focus from a pointer or touch press never scrolls, so the tap always lands
 * on the row it was aimed at.
 */
export function useSidebarRows() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const scroll = ref.current;
    if (!scroll) return;
    let pressedAt = -Infinity;
    const press = () => { pressedAt = performance.now(); };
    const focus = (event: FocusEvent) => {
      const row = (event.target as HTMLElement).closest<HTMLElement>('button, a[href], [role="button"]');
      if (!row || !scroll.contains(row) || performance.now() - pressedAt < 1000) return;
      row.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    };
    scroll.addEventListener('pointerdown', press, { capture: true, passive: true });
    scroll.addEventListener('focusin', focus);
    return () => { scroll.removeEventListener('pointerdown', press, { capture: true }); scroll.removeEventListener('focusin', focus); };
  });
  return ref;
}
