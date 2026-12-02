import { useRef, useState, type PointerEvent } from 'react';

/** Touch uses pointer capture; desktop keeps the native drag transfer for accessible handles. */
export function useDashboardDrag(move?: (from: string, to: string) => void) {
  const gesture = useRef<{ id: string; pointer: number; x: number; y: number; active: boolean; target?: string }>();
  const [dragging, setDragging] = useState(''), [target, setTarget] = useState(''), [announcement, announce] = useState('');
  const clear = () => { gesture.current = undefined; setDragging(''); setTarget(''); };
  const locate = (x: number, y: number) => document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-dashboard-slot]')?.dataset.dashboardSlot;
  const finish = (event: PointerEvent<HTMLElement>, cancel = false) => {
    const active = gesture.current;
    if (!active || active.pointer !== event.pointerId) return;
    if (!cancel && active.active && active.target && active.target !== active.id) {
      move?.(active.id, active.target); announce('Widget moved.');
    }
    clear();
  };
  return { dragging, target, announcement,
    nativeStart: (id: string) => { setDragging(id); announce('Drag to another widget to change its position.'); },
    nativeOver: (id: string) => setTarget(id),
    nativeDrop: (from: string, to: string) => { if (from !== to) { move?.(from, to); announce('Widget moved.'); } clear(); },
    clear,
    handlers: {
      onPointerDown: (event: PointerEvent<HTMLElement>) => {
        if (!move || event.pointerType === 'mouse' || event.button !== 0) return;
        const handle = (event.target as HTMLElement).closest<HTMLButtonElement>('.dashboard-drag');
        if (!handle || handle.disabled) return;
        const id = handle.closest<HTMLElement>('[data-dashboard-slot]')?.dataset.dashboardSlot;
        if (!id) return;
        gesture.current = { id, pointer: event.pointerId, x: event.clientX, y: event.clientY, active: false };
        event.currentTarget.setPointerCapture(event.pointerId);
      },
      onPointerMove: (event: PointerEvent<HTMLElement>) => {
        const active = gesture.current;
        if (!active || active.pointer !== event.pointerId) return;
        if (!active.active && Math.hypot(event.clientX - active.x, event.clientY - active.y) < 6) return;
        active.active = true; event.preventDefault(); setDragging(active.id);
        active.target = locate(event.clientX, event.clientY); setTarget(active.target ?? '');
        // Scroll the nearest scrollable container as the handle reaches its edge.
        let scroller: HTMLElement | null = event.currentTarget.parentElement;
        while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
        if (scroller) {
          const bounds = scroller.getBoundingClientRect();
          if (event.clientY < bounds.top + 64) scroller.scrollTop -= 24;
          else if (event.clientY > bounds.bottom - 64) scroller.scrollTop += 24;
        }
      },
      onPointerUp: (event: PointerEvent<HTMLElement>) => finish(event),
      onPointerCancel: (event: PointerEvent<HTMLElement>) => finish(event, true),
      onLostPointerCapture: () => clear(),
    },
  };
}
