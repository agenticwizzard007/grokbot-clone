import { forwardRef, type HTMLAttributes, type ReactNode } from 'react';
import '../../styles/layout.css';

type Props = HTMLAttributes<HTMLDivElement>;
const classes = (...values: (string | undefined | false)[]) => values.filter(Boolean).join(' ');

/** The width describes the content column, excluding symmetric page gutters. */
export function Page({ type = 'form', title, helper, children, className, ...props }: Omit<Props, 'title'> & {
  type?: 'form' | 'list' | 'chat' | 'wide' | 'bot'; title?: ReactNode; helper?: ReactNode;
}) {
  return <div {...props} data-layout="page" data-page-type={type} className={classes('layout-page', className)}>
    <div className="layout-page__content">
      {(title || helper) && <header className="layout-page__header">{title && <h1>{title}</h1>}{helper && <p>{helper}</p>}</header>}
      {children}
    </div>
  </div>;
}

export function Section({ title, action, footer, children, className, ...props }: Omit<Props, 'title'> & { title?: ReactNode; action?: ReactNode; footer?: ReactNode }) {
  return <section {...props} data-layout="section" className={classes('layout-section', className)}>
    {(title || action) && <header className="layout-section__header">{title && <h2>{title}</h2>}{action}</header>}
    <div className="layout-section__content">{children}</div>
    {footer && <footer className="layout-section__footer">{footer}</footer>}
  </section>;
}

export const Card = forwardRef<HTMLDivElement, Props & { variant?: 'list'; tone?: 'warning' }>(function Card({ variant, tone, children, className, ...props }, ref) {
  return <div ref={ref} {...props} data-layout="card" className={classes('layout-card', variant === 'list' && 'layout-card--list', tone && `layout-card--${tone}`, className)}>{children}</div>;
});

export function Row({ leading, title, subtitle, trailing, children, className, ...props }: Omit<Props, 'title'> & {
  leading?: ReactNode; title: ReactNode; subtitle?: ReactNode; trailing?: ReactNode;
}) {
  return <div {...props} data-layout="row" className={classes('layout-row', className)}>
    {leading && <span className="layout-row__leading">{leading}</span>}
    <div className="layout-row__text"><div className="layout-row__title">{title}</div>{subtitle && <div className="layout-row__subtitle">{subtitle}</div>}{children}</div>
    {trailing && <div className="layout-row__trailing">{trailing}</div>}
  </div>;
}

export function ButtonGroup({ stack = false, children, className, ...props }: Props & { stack?: boolean }) {
  return <div {...props} data-layout="button-group" className={classes('layout-button-group', stack && 'layout-button-group--stack', className)}>{children}</div>;
}
