import { lazy, memo, Suspense, useEffect, useRef, useState } from 'react';

let rendererModule: Promise<typeof import('./MarkdownRenderer')> | undefined;
/** Load the parser chunk once. The transcript waits for it before showing history, so parsed messages never resize after first paint. */
export const preloadMarkdown = () => (rendererModule ??= import('./MarkdownRenderer'));
const Renderer = lazy(() => preloadMarkdown().then(m => ({ default: m.Markdown })));

/** Assistant message markdown: paragraphs, lists, blockquotes, inline code, code blocks (screen 02), tables. */
export const Markdown = memo(function Markdown({ text, savedFileLinks, headingOffset = 0 }: { text: string; savedFileLinks?: string[]; headingOffset?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { setVisible(true); observer.disconnect(); }
    }, { root: element.closest('.transcript'), rootMargin: '200px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const plain = <div className="md" style={{ whiteSpace: 'pre-wrap' }}>{text}</div>;
  // Plain text paints first. Parse only messages near the viewport, including
  // when a previously paged conversation is reopened from the local cache.
  return <div ref={ref}>{visible ? <Suspense fallback={plain}><Renderer headingOffset={headingOffset} text={text} savedFileLinks={savedFileLinks} /></Suspense> : plain}</div>;
});
