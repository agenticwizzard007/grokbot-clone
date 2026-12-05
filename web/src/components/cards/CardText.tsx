import React, { type MouseEvent } from 'react';
import { useDisplayText } from '../../lib/useDisplayText';
import { inAppScreen, linkParts } from '../../lib/linkLabel';

/**
 * Card prompt text (questions, reasons, titles) is plain text, not Markdown. Bare URLs in it render as
 * links with a human label, so an internal id in a link target is never printed, and the href stays
 * exact. A link to this app's own live screen opens the in-app viewer in Take control.
 */
export function CardText({ text }: { text: string }) {
  const clean = useDisplayText();
  return <React.Fragment>{linkParts(clean(text)).map((part, index) => typeof part === 'string' ? part : <CardLink key={index} href={part.href} label={part.label} />)}</React.Fragment>;
}

function CardLink({ href, label }: { href: string; label: string }) {
  const screen = inAppScreen(href);
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!screen || event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    void import('./TakeoverCard').then(module => module.takeOver(screen));
  };
  return <a className="card__link" href={href} target={screen ? undefined : '_blank'} rel="noreferrer noopener" onClick={open}>{label}</a>;
}

/** The same text where a link cannot go (inside an option button): URLs read as their label. */
export function cardPlainText(text: string, clean: (text: string) => string) {
  return linkParts(clean(text)).map(part => typeof part === 'string' ? part : part.label).join('');
}
