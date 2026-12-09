import { Children, cloneElement, isValidElement, useCallback, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode, type ReactElement } from 'react';
import { ChevronDown } from 'lucide-react';
import '../styles/priority-nav.css';

type NavButton = ReactElement<ButtonHTMLAttributes<HTMLButtonElement>>;
/** Intrinsic tabs with a stable, single row. Measurements never depend on the visible subset. */
export function PriorityNav({ children, label, className = '', primary = false, role = 'navigation', activation }: {
  children: ReactNode; label: string; className?: string; primary?: boolean; role?: 'navigation' | 'tablist' | 'radiogroup' | 'group'; activation?: 'automatic';
}) {
  const items = Children.toArray(children).filter(isValidElement) as NavButton[];
  const active = items.findIndex(item => item.props['aria-current'] || item.props['aria-selected'] || item.props['aria-pressed'] || item.props['aria-checked'] === true);
  const root = useRef<HTMLDivElement>(null), measure = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState<number[]>([]), [open, setOpen] = useState(false);
  const id = useId();
  const composite = role === 'tablist' || role === 'radiogroup';
  const automatic = composite || activation === 'automatic';
  const pendingFocus = useRef<number | null>(null);
  const Container = role === 'navigation' ? 'nav' : 'div';
  useLayoutEffect(() => setOpen(false), [active]);
  const update = useCallback(() => {
    const host = root.current!, ruler = measure.current!;
    const widths = Array.from(ruler.children, el => parseFloat(getComputedStyle(el).width));
    const more = widths.pop()!, gap = primary ? 4 : 8, available = host.clientWidth;
    const width = (indices: number[], overflow: boolean) => indices.reduce((sum, index) => sum + widths[index], 0) + gap * Math.max(0, indices.length - (overflow ? 0 : 1)) + (overflow ? more : 0) - (primary && indices.length ? 6 : 0);
    const all = widths.map((_, index) => index);
    let next = all;
    if (width(all, false) > available) {
      next = active < 0 ? [] : [active];
      // Keep the designed order: a contiguous prefix plus the active item, never a later item in place of an earlier one.
      for (const index of all) {
        if (next.includes(index)) continue;
        if (width([...next, index], true) > available) break;
        next.push(index);
      }
      next.sort((a, b) => a - b);
    }
    setVisible(previous => previous.join(',') === next.join(',') ? previous : next);
  }, [active, primary]);
  const updateRef = useRef(update);
  // Re-measure changed labels/selection without replacing the observer.
  useLayoutEffect(() => { updateRef.current = update; update(); }, [update, children]);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => updateRef.current());
    observer.observe(root.current!); observer.observe(measure.current!);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (pendingFocus.current !== active) return;
    const target = root.current?.querySelector<HTMLElement>(`.priority-nav__row [data-nav-index="${active}"]`);
    if (target) { target.focus({ preventScroll: true }); pendingFocus.current = null; }
  }, [active, visible]);
  useLayoutEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  const hidden = items.map((_, index) => index).filter(index => !visible.includes(index));
  const close = () => { setOpen(false); trigger.current?.focus(); };
  const button = (item: NavButton, index: number, measuring = false, inMenu = false) => cloneElement(item, {
    className: 'priority-nav__button', 'data-nav-index': index,
    ...(automatic ? { tabIndex: index === (active < 0 ? 0 : active) ? 0 : -1 } : {}),
    ...(measuring ? { tabIndex: -1, id: undefined } : {}),
    ...(inMenu ? { role: 'menuitem', tabIndex: -1, 'aria-selected': undefined, 'aria-pressed': undefined, 'aria-checked': undefined, id: undefined,
      onClick: (event) => { item.props.onClick?.(event); setOpen(false); requestAnimationFrame(() => root.current?.querySelector<HTMLButtonElement>(`.priority-nav__row [data-nav-index="${index}"]`)?.focus()); } } : {}),
  } as ButtonHTMLAttributes<HTMLButtonElement>);
  const more = <><span>More</span><ChevronDown size={16} aria-hidden /></>;
  return <Container ref={root} role={composite ? undefined : role} aria-label={composite ? undefined : label} className={`priority-nav ${primary ? 'priority-nav--primary' : 'bot-secondary-nav'} ${className}`}>
    <div className="priority-nav__row" onKeyDown={event => {
      const vertical = role === 'radiogroup' && ['ArrowDown', 'ArrowUp'].includes(event.key);
      if (!vertical && !['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
      const key = vertical ? (event.key === 'ArrowDown' ? 'ArrowRight' : 'ArrowLeft') : event.key;
      const index = (event.target as HTMLElement).closest<HTMLElement>('[data-nav-index]')?.dataset.navIndex;
      if (automatic && index !== undefined) {
        const at = Number(index), next = key === 'Home' ? 0 : key === 'End' ? items.length - 1 : (at + (key === 'ArrowRight' ? 1 : items.length - 1)) % items.length;
        event.preventDefault(); pendingFocus.current = next;
        // The measuring copy retains the real activation handler for overflowed tabs.
        (root.current?.querySelector<HTMLButtonElement>(`.priority-nav__row [data-nav-index="${next}"]`) ?? measure.current?.querySelector<HTMLButtonElement>(`[data-nav-index="${next}"]`))?.click();
        if (next === active) { (event.target as HTMLElement).focus(); pendingFocus.current = null; }
        return;
      }
      const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button, a')];
      const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
      event.preventDefault(); buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (at + (event.key === 'ArrowRight' ? 1 : buttons.length - 1)) % buttons.length]?.focus();
    }}>
      {composite ? <div className="priority-nav__tabs" role={role} aria-label={label}>{visible.map(index => button(items[index], index))}</div> : visible.map(index => button(items[index], index))}
      {!!hidden.length && <button ref={trigger} type="button" className="priority-nav__button priority-nav__more" aria-haspopup="menu" aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)} onKeyDown={event => { if (['ArrowDown', 'ArrowUp'].includes(event.key)) { event.preventDefault(); setOpen(true); } }}>{more}</button>}
    </div>
    {open && !!hidden.length && <div ref={menu} className="priority-nav__menu" id={id} role="menu" aria-label={`${label} more`} onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
      if (event.key === 'Tab') { setOpen(false); return; }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault(); const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
      const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (at + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length]?.focus();
    }}>{hidden.map(index => button(items[index], index, false, true))}</div>}
    <div className="priority-nav__measure-clip" aria-hidden="true"><div ref={measure} className="priority-nav__measure">{items.map((item, index) => button(item, index, true))}<button type="button" tabIndex={-1} className="priority-nav__button">{more}</button></div></div>
  </Container>;
}
