import { Children, cloneElement, isValidElement, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode, type ReactElement } from 'react';
import { ChevronDown } from 'lucide-react';
import '../styles/priority-nav.css';

type NavButton = ReactElement<ButtonHTMLAttributes<HTMLButtonElement>>;
/** Intrinsic tabs with a stable, single row. Measurements never depend on the visible subset. */
export function PriorityNav({ children, label, className = '', primary = false, role = 'navigation' }: {
  children: ReactNode; label: string; className?: string; primary?: boolean; role?: 'navigation' | 'tablist' | 'group';
}) {
  const items = Children.toArray(children).filter(isValidElement) as NavButton[];
  const active = items.findIndex(item => item.props['aria-current'] || item.props['aria-selected'] || item.props['aria-pressed']);
  const root = useRef<HTMLDivElement>(null), measure = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState<number[]>([]), [open, setOpen] = useState(false);
  const id = useId();
  const Container = role === 'navigation' ? 'nav' : 'div';
  useLayoutEffect(() => setOpen(false), [active]);
  // Text can change after loading (for example collection counts), so measure after every render.
  useLayoutEffect(() => {
    const host = root.current!, ruler = measure.current!;
    const update = () => {
      const widths = Array.from(ruler.children, el => parseFloat(getComputedStyle(el).width));
      const more = widths.pop()!, gap = primary ? 4 : 8, available = host.clientWidth;
      const width = (indices: number[], overflow: boolean) => indices.reduce((sum, index) => sum + widths[index], 0) + gap * Math.max(0, indices.length - (overflow ? 0 : 1)) + (overflow ? more : 0) - (primary && indices.length ? 6 : 0);
      const all = items.map((_, index) => index);
      let next = all;
      if (width(all, false) > available) {
        next = active < 0 ? [] : [active];
        for (const index of all) if (!next.includes(index) && width([...next, index], true) <= available) next.push(index);
        next.sort((a, b) => a - b);
      }
      setVisible(previous => previous.join(',') === next.join(',') ? previous : next);
    };
    update();
    const observer = new ResizeObserver(update); observer.observe(host); observer.observe(ruler);
    return () => observer.disconnect();
  });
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
    ...(measuring ? { tabIndex: -1, id: undefined } : {}),
    ...(inMenu ? { role: 'menuitem', tabIndex: -1, 'aria-selected': undefined, 'aria-pressed': undefined, id: undefined,
      onClick: (event) => { item.props.onClick?.(event); setOpen(false); requestAnimationFrame(() => root.current?.querySelector<HTMLButtonElement>(`.priority-nav__row [data-nav-index="${index}"]`)?.focus()); } } : {}),
  } as ButtonHTMLAttributes<HTMLButtonElement>);
  const more = <><span>More</span><ChevronDown size={16} aria-hidden /></>;
  return <Container ref={root} role={role} aria-label={label} className={`priority-nav ${primary ? 'priority-nav--primary' : 'bot-secondary-nav'} ${className}`}>
    <div className="priority-nav__row" onKeyDown={event => {
      if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
      const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
      const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
      event.preventDefault(); buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (at + (event.key === 'ArrowRight' ? 1 : buttons.length - 1)) % buttons.length]?.focus();
    }}>
      {visible.map(index => button(items[index], index))}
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
