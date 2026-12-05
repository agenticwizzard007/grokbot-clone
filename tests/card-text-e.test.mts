// FIX-E item 2: card prompt text (plain text, not Markdown) never prints internal ids. A bare URL renders
// as a link with a human label and an exact href, and a two-sentence prompt keeps its line break.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CardText, cardPlainText } from '../web/src/components/cards/CardText.js';
import { linkParts, splitUrls, urlLabel } from '../web/src/lib/linkLabel.js';
import { INTERNAL_ID_PATTERN, stripInternalIds } from '../web/src/lib/stripInternalIds.js';

const live = 'Please sign in on the live screen: https://swarm-team-app.fly.dev/?screen=bot_0bPEauT14fAW\nNo Conductor settings have changed.';
const visible = (html: string) => html.replace(/<[^>]+>/g, '');

test('the live question text links the screen with a human label and never prints the id', () => {
  const html = renderToStaticMarkup(React.createElement('div', { className: 'question-card__q' }, React.createElement(CardText, { text: live })));
  assert.match(html, /<a class="card__link" href="https:\/\/swarm-team-app\.fly\.dev\/\?screen=bot_0bPEauT14fAW"[^>]*>the live screen<\/a>/);
  assert.doesNotMatch(visible(html), INTERNAL_ID_PATTERN, 'no internal id in visible text');
  // The sentence already names the screen, so that phrase is the link and the URL is not repeated.
  assert.equal(visible(html), 'Please sign in on the live screen.\nNo Conductor settings have changed.', 'one sentence per line, no repeated label');
  assert.equal((html.match(/<a /g) ?? []).length, 1);
  // Options are buttons, so their URLs read as the label without a nested link.
  assert.equal(cardPlainText('Done https://swarm-team-app.fly.dev/?screen=bot_0bPEauT14fAW', text => stripInternalIds(text)), 'Done the live screen');
});

test('other URLs: an id becomes the site name, a URL without ids stays readable, punctuation stays outside', () => {
  const html = renderToStaticMarkup(React.createElement(CardText, { text: 'See https://example.com/runs/job_N496h842sXoc. Or https://example.com/docs/setup, then (https://example.com/a_(b)).' }));
  assert.match(html, /href="https:\/\/example\.com\/runs\/job_N496h842sXoc"[^>]*>example\.com<\/a>\. Or /);
  assert.match(html, /href="https:\/\/example\.com\/docs\/setup"[^>]*>https:\/\/example\.com\/docs\/setup<\/a>, then \(/);
  assert.match(html, /href="https:\/\/example\.com\/a_\(b\)"[^>]*>https:\/\/example\.com\/a_\(b\)<\/a>\)\./);
  assert.doesNotMatch(visible(html), INTERNAL_ID_PATTERN);
});

test('prose ids are still redacted, run ids included', () => {
  assert.equal(cardPlainText('Retry run_AbCdEf123456 for bot_0bPEauT14fAW', text => stripInternalIds(text)), 'Retry run for a Bot');
  assert.equal(urlLabel('https://example.com/plain'), null);
  assert.deepEqual(splitUrls('a https://x.test/?q=1! b'), ['a ', { href: 'https://x.test/?q=1' }, '! b']);
});

test('a URL is folded into the phrase before it only when that phrase is its label', () => {
  const url = 'https://swarm-team-app.fly.dev/?screen=bot_0bPEauT14fAW';
  assert.deepEqual(linkParts(`Open the live screen ${url} now`), ['Open ', { href: url, label: 'the live screen' }, ' now']);
  assert.deepEqual(linkParts(`Use this: ${url}`), ['Use this: ', { href: url, label: 'the live screen' }]);
  assert.deepEqual(linkParts(`The Live Screen: ${url}`), [{ href: url, label: 'The Live Screen' }, '.']);
  assert.deepEqual(linkParts(`Sign in on the live screen: ${url} when ready.`), ['Sign in on ', { href: url, label: 'the live screen' }, ' when ready.']);
  assert.deepEqual(linkParts('Docs: https://example.com/docs'), ['Docs: ', { href: 'https://example.com/docs', label: 'https://example.com/docs' }]);
});
