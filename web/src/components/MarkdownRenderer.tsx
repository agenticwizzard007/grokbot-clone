import React from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import { inAppHash } from '../lib/savedFiles';
import { externalHref, relativeMarkdownHref } from '../lib/externalLinks';
import { urlLabel } from '../lib/linkLabel';

/**
 * A bare URL keeps its exact target (internal ids included, or the link would break). Its visible
 * text is the URL itself, so when that would show an internal id, show the site name instead.
 */
function linkLabel(children: React.ReactNode, href: string | undefined): React.ReactNode {
  if (typeof children !== 'string' || !href || children !== href) return children;
  return urlLabel(href) ?? children;
}

function MarkdownLink({ node: _n, children, ...props }: React.ComponentProps<'a'> & { node?: unknown }) {
  // Markdown URI normalization encodes IPv6 host brackets, which URL parsing cannot accept as a host.
  const href = props.href?.replace(/^((?:https?:)?\/\/)%5b([\da-f:.]+)%5d(?=[:/?#]|$)/i, '$1[$2]');
  const local = relativeMarkdownHref(href);
  // Preserve the base ReactMarkdown contact/chat protocols. Its URL transform also rejects unsafe schemes.
  const contact = /^(?:mailto|ircs?|xmpp):/i.test(href ?? '');
  if (!local && !contact && !externalHref(href)) return <>{children}</>;
  // Hash navigation keeps the transcript and its Back history in this tab.
  return <a {...props} href={href} target={inAppHash(href) ? undefined : '_blank'} rel="noreferrer noopener">{linkLabel(children, href)}</a>;
}

const components: Components = {
  a: MarkdownLink,
  table: ({ node: _n, ...props }) => (
    <div className="md-table"><table {...props} /></div>
  ),
};

/** Assistant message markdown: paragraphs, lists, blockquotes, inline code, code blocks (screen 02), tables. */
export const Markdown = React.memo(function Markdown({ text, savedFileLinks, headingOffset = 0 }: { text: string; savedFileLinks?: string[]; headingOffset?: number }) {
  const renderedComponents = React.useMemo<Components>(() => savedFileLinks?.length ? {
    ...components,
    a: props => {
      const hash = inAppHash(props.href);
      // The completed tool result owns this navigation, even if the model repeats it.
      if (hash && savedFileLinks.includes(hash)) return (props.children === 'View saved files' || props.children === 'View Files' || props.children === 'View Artifacts') ? null : <>{props.children}</>;
      return <MarkdownLink {...props} />;
    },
  } : components, [savedFileLinks]);
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]} components={headingOffset ? { ...renderedComponents, ...Object.fromEntries([1, 2, 3, 4, 5, 6].map(level => [`h${level}`, ({ node: _n, ...props }: React.HTMLAttributes<HTMLHeadingElement> & { node?: unknown }) => React.createElement(`h${Math.min(6, level + headingOffset)}`, props)])) } : renderedComponents}>{text}</ReactMarkdown>
    </div>
  );
});
