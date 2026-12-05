// FIX-D item 1: markdown links in stored Bot text must render as one anchor, never as literal
// "[label](" text with an autolink inside it. The id redaction pass used to rewrite bot_ ids inside
// the link target and eat its closing ")", which broke the link before Markdown ever saw it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from '../web/src/components/MarkdownRenderer.js';
import { stripInternalIds, INTERNAL_ID_PATTERN } from '../web/src/lib/stripInternalIds.js';

const names: Record<string, string> = { bot_0bPEauT14fAW: 'QA Test Bot' };
const clean = (text: string) => stripInternalIds(text, { botName: id => names[id] });
const render = (text: string) => renderToStaticMarkup(React.createElement(Markdown, { text: clean(text) }));
const anchors = (html: string) => [...html.matchAll(/<a href="([^"]*)"[^>]*>(.*?)<\/a>/g)].map(m => ({ href: m[1].replace(/&amp;/g, '&'), text: m[2] }));

test('the stored sign-in message renders one link with the exact target', () => {
  const html = render('Please [sign in on my screen](https://swarm-team-app.fly.dev/?screen=bot_0bPEauT14fAW) so I can continue');
  assert.deepEqual(anchors(html), [{ href: 'https://swarm-team-app.fly.dev/?screen=bot_0bPEauT14fAW', text: 'sign in on my screen' }]);
  assert.equal(html, '<div class="md"><p>Please <a href="https://swarm-team-app.fly.dev/?screen=bot_0bPEauT14fAW" target="_blank" rel="noreferrer noopener">sign in on my screen</a> so I can continue</p></div>');
  assert.doesNotMatch(html, /\[sign in|\]\(/);
});

test('markdown links win over autolinking for several link shapes', () => {
  const cases: Array<[string, string, string]> = [
    ['See [the report](https://example.com/a?b=1&c=2#top).', 'https://example.com/a?b=1&c=2#top', 'the report'],
    ['Read [Function](https://en.wikipedia.org/wiki/Function_(mathematics)) first.', 'https://en.wikipedia.org/wiki/Function_(mathematics)', 'Function'],
    ['Open [https://example.com/x](https://example.com/x), then reply!', 'https://example.com/x', 'https://example.com/x'],
    ['Done: [task view](#tasks/task_AbCdEf123456)?', '#tasks/task_AbCdEf123456', 'task view'],
    ['Try [screen](https://swarm-team-app.fly.dev/?screen=bot_0bPEauT14fAW&mode=control) (it is live).', 'https://swarm-team-app.fly.dev/?screen=bot_0bPEauT14fAW&mode=control', 'screen'],
    ['(see [docs](https://example.com/docs))', 'https://example.com/docs', 'docs'],
  ];
  for (const [text, href, label] of cases) {
    const html = render(text);
    assert.deepEqual(anchors(html), [{ href, text: label }], text);
    assert.doesNotMatch(html, /\]\(/, text);
  }
});

test('bare URLs autolink with trailing punctuation left outside the link', () => {
  assert.deepEqual(anchors(render('Visit https://example.com/path?q=1.')), [{ href: 'https://example.com/path?q=1', text: 'https://example.com/path?q=1' }]);
  assert.deepEqual(anchors(render('(https://example.com/a_(b))')), [{ href: 'https://example.com/a_(b)', text: 'https://example.com/a_(b)' }]);
  assert.deepEqual(anchors(render('Go to https://example.com, then stop!')), [{ href: 'https://example.com', text: 'https://example.com' }]);
});

test('a bare URL with an internal id keeps its target but never shows the id', () => {
  const html = render('Open https://swarm-team-app.fly.dev/?screen=bot_0bPEauT14fAW now');
  assert.deepEqual(anchors(html), [{ href: 'https://swarm-team-app.fly.dev/?screen=bot_0bPEauT14fAW', text: 'swarm-team-app.fly.dev' }]);
  assert.doesNotMatch(html.replace(/href="[^"]*"/g, ''), INTERNAL_ID_PATTERN);
});

test('no autolinking inside code or inside existing anchors', () => {
  const inline = render('Run `curl https://example.com/x` now');
  assert.deepEqual(anchors(inline), []);
  assert.match(inline, /<code>curl https:\/\/example.com\/x<\/code>/);
  const block = render('```\nhttps://example.com/y\n```');
  assert.deepEqual(anchors(block), []);
  assert.deepEqual(anchors(render('<https://example.com/z>')), [{ href: 'https://example.com/z', text: 'https://example.com/z' }]);
});

test('prose ids are still redacted around links', () => {
  assert.equal(clean('Ask bot_0bPEauT14fAW via [link](https://x.test/?b=bot_0bPEauT14fAW).'), 'Ask QA Test Bot via [link](https://x.test/?b=bot_0bPEauT14fAW).');
  assert.equal(clean('Connected (ca_AbC123xyz) fine'), 'Connected fine');
});
