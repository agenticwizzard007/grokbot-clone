import assert from 'node:assert/strict';
import test from 'node:test';
import { compareDefaultView } from './client-defaults-compare.mjs';

const key = '390-light-bot-activity';
const expected = {
  tokens: { '--color-bg-pane': '#FFFFFF' },
  nodes: [
    { class: 'shell-header', rect: [0, 0, 390, 64], font: '14px Inter' },
    { class: 'layout-page flow-page', rect: [0, 117, 390, 286] },
    { class: 'layout-card', rect: [16, 293, 358, 94] },
    { class: 'phone-tabs', rect: [0, 787, 390, 57] },
  ],
};
const reviewed = { [key]: {
  reason: 'Shared Flow navigation replaces the temporary header and fallback tabs.',
  navigation: [{ class: 'shell-header', rect: [0, 0, 390, 56] }],
} };
function changed() {
  const value = structuredClone(expected);
  value.nodes.pop();
  value.nodes[0].rect[3] = 56;
  return value;
}

test('unlisted default views require the complete snapshot to match', () => {
  assert.equal(compareDefaultView(key, structuredClone(expected), expected), 'matched');
  assert.throws(() => compareDefaultView(key, changed(), expected), /390-light-bot-activity/);
});
test('a reviewed navigation change still compares the complete content and tokens', () => {
  assert.equal(compareDefaultView(key, changed(), expected, reviewed), 'reviewed');
});
test('a reviewed view rejects token differences', () => {
  const value = changed(); value.tokens['--color-bg-pane'] = '#000000';
  assert.throws(() => compareDefaultView(key, value, expected, reviewed), /token maps/);
});
test('a reviewed view rejects changed Page bounding boxes', () => {
  const value = changed(); value.nodes[1].rect[2] -= 8;
  assert.throws(() => compareDefaultView(key, value, expected, reviewed), /Page geometry/);
});
test('a reviewed view rejects changed card bounding boxes', () => {
  const value = changed(); value.nodes[2].rect[3] += 8;
  assert.throws(() => compareDefaultView(key, value, expected, reviewed), /Page geometry/);
});
test('reviewed navigation must match its recorded bounding boxes', () => {
  const value = changed(); value.nodes[0].rect[3] += 8;
  assert.throws(() => compareDefaultView(key, value, expected, reviewed), /reviewed navigation boxes/);
});
test('reviewed navigation cannot change styles', () => {
  const value = changed(); value.nodes[0].font = '16px serif';
  assert.throws(() => compareDefaultView(key, value, expected, reviewed), /navigation styles/);
});
test('a reviewed view must retain the Page primitive', () => {
  const value = changed(); value.nodes.splice(1, 1);
  assert.throws(() => compareDefaultView(key, value, expected, reviewed), /Page exists/);
});
test('stale reviews must be removed when the pin already matches', () => {
  assert.throws(() => compareDefaultView(key, expected, expected, reviewed), /remove the review/);
});

const settingsKey = '390-light-settings';
const settingsExpected = {
  tokens: expected.tokens,
  nodes: [
    { tag: 'HEADER', class: 'shell-header', rect: [0, 0, 390, 56], font: '14px Inter' },
    { tag: 'DIV', class: 'layout-page', rect: [0, 56, 390, 810], padding: '16px' },
    { tag: 'SECTION', class: 'layout-section settings-nav__group', rect: [16, 230, 358, 370] },
    { tag: 'DIV', class: 'layout-card layout-card--list settings-nav__items', rect: [16, 262, 358, 338] },
    { tag: 'SECTION', class: 'layout-section settings-nav__group', rect: [16, 624, 358, 226] },
    { tag: 'H2', class: '', rect: [24, 627, 81.2, 18] },
    { tag: 'DIV', class: 'layout-card layout-card--list settings-nav__items', rect: [16, 656, 358, 194] },
    { tag: 'NAV', class: 'phone-tabs', rect: [0, 787, 390, 57] },
  ],
};
const rectangles = [
  [1, [0, 56, 390, 858]], [2, [16, 230, 358, 418]], [3, [16, 262, 358, 386]],
  [4, [16, 672, 358, 226]], [5, [24, 675, 81.2, 18]], [6, [16, 704, 358, 194]],
].map(([index, after]) => ({ index, tag: settingsExpected.nodes[index].tag,
  class: settingsExpected.nodes[index].class, before: settingsExpected.nodes[index].rect, after }));
const settingsReviewed = { [settingsKey]: { reason: 'The Agents row adds 48px to Workspace and shifts Connections by 48px.', rectangles } };
function settingsChanged() {
  const value = structuredClone(settingsExpected);
  for (const { index, after } of rectangles) value.nodes[index].rect = [...after];
  return value;
}
test('listed Settings rectangles retain a complete exact snapshot assertion', () => {
  assert.equal(compareDefaultView(settingsKey, settingsChanged(), settingsExpected, settingsReviewed), 'reviewed');
  assert.throws(() => compareDefaultView(settingsKey, settingsChanged(), settingsExpected), /390-light-settings/);
});
for (const [name, change] of [
  ['tokens', value => { value.tokens['--color-bg-pane'] = '#000000'; }],
  ['unlisted header', value => { value.nodes[0].rect[3] += 1; }],
  ['unlisted phone tabs', value => { value.nodes[7].rect[1] -= 1; }],
  ['listed Page dimensions', value => { value.nodes[1].rect[2] -= 1; }],
  ['listed card dimensions', value => { value.nodes[3].rect[3] += 1; }],
  ['styles', value => { value.nodes[1].padding = '24px'; }],
  ['node order', value => { [value.nodes[4], value.nodes[5]] = [value.nodes[5], value.nodes[4]]; }],
  ['extra nodes', value => { value.nodes.push(structuredClone(value.nodes[3])); }],
  ['missing nodes', value => { value.nodes.splice(3, 1); }],
]) test(`reviewed Settings rectangles reject changed ${name}`, () => {
  const value = settingsChanged(); change(value);
  assert.throws(() => compareDefaultView(settingsKey, value, settingsExpected, settingsReviewed));
});
test('rectangle reviews reject a changed pin, wrong identity, duplicate index and invalid boxes', () => {
  for (const edit of [
    review => { review.rectangles[0].before[3] += 1; },
    review => { review.rectangles[0].class = 'layout-card'; },
    review => { review.rectangles[0].tag = 'SECTION'; },
    review => { review.rectangles[0].index = 99; },
    review => { review.rectangles.push(review.rectangles[0]); },
    review => { review.rectangles[0].after = [0, 0, -1, 40]; },
    review => { review.rectangles[0].after = [0, 0, 390, Infinity]; },
    review => { review.rectangles[0].after = [0, 0, 390]; },
    review => { review.rectangles = []; },
    review => { review.reason = ' '; },
    review => { review.navigation = []; },
  ]) {
    const reviews = structuredClone(settingsReviewed); edit(reviews[settingsKey]);
    assert.throws(() => compareDefaultView(settingsKey, settingsChanged(), settingsExpected, reviews));
  }
});
test('rectangle reviews reject stale entries even when other rectangles differ', () => {
  const reviews = structuredClone(settingsReviewed);
  reviews[settingsKey].rectangles[0].after = [...reviews[settingsKey].rectangles[0].before];
  assert.throws(() => compareDefaultView(settingsKey, settingsChanged(), settingsExpected, reviews), /remove unchanged rectangle review/);
  assert.throws(() => compareDefaultView(settingsKey, settingsExpected, settingsExpected, settingsReviewed), /remove the review/);
});

const insertedNodes = [
  { tag: 'SECTION', class: 'layout-section', rect: [16, 182, 358, 180], font: '14px Inter', padding: '0px', gap: '8px', radius: '0px', background: 'transparent' },
  { tag: 'H2', class: '', rect: [16, 185, 68, 18], font: '600 13px Inter', padding: '0px', gap: 'normal', radius: '0px', background: 'transparent' },
  { tag: 'DIV', class: 'layout-card', rect: [16, 214, 358, 148], font: '14px Inter', padding: '16px', gap: '8px', radius: '12px', background: '#FFFFFF' },
];
const contentReviewed = structuredClone(settingsReviewed);
contentReviewed[settingsKey].insertions = [{ index: 2, before: structuredClone(settingsExpected.nodes[2]), nodes: insertedNodes }];
function contentChanged() {
  const value = settingsChanged();
  value.nodes.splice(2, 0, ...structuredClone(insertedNodes));
  return value;
}
test('reviewed additions require exact full nodes and leave the pin untouched', () => {
  const pin = structuredClone(settingsExpected), reviews = structuredClone(contentReviewed);
  assert.equal(compareDefaultView(settingsKey, contentChanged(), pin, reviews), 'reviewed');
  assert.deepEqual(pin, settingsExpected);
  assert.deepEqual(reviews, contentReviewed);
  assert.throws(() => compareDefaultView(settingsKey, contentChanged(), pin, settingsReviewed));
});
for (const [name, change] of [
  ['tokens', value => { value.tokens['--color-bg-pane'] = '#000000'; }],
  ['inserted geometry', value => { value.nodes[2].rect[3] += 1; }],
  ['inserted styles', value => { value.nodes[4].padding = '24px'; }],
  ['inserted identity', value => { value.nodes[3].tag = 'H1'; }],
  ['inserted order', value => { [value.nodes[2], value.nodes[3]] = [value.nodes[3], value.nodes[2]]; }],
  ['unlisted geometry', value => { value.nodes[0].rect[3] += 1; }],
  ['existing styles', value => { value.nodes[1].padding = '24px'; }],
  ['extra nodes', value => { value.nodes.push(structuredClone(insertedNodes[0])); }],
  ['missing added nodes', value => { value.nodes.splice(2, 1); }],
  ['missing existing nodes', value => { value.nodes.splice(5, 1); }],
]) test(`reviewed additions reject changed ${name}`, () => {
  const value = contentChanged(); change(value);
  assert.throws(() => compareDefaultView(settingsKey, value, settingsExpected, contentReviewed));
});
test('insertions reject invalid anchors, indices, node records and stale reviews', () => {
  for (const edit of [
    review => { review.insertions[0].before.rect[3] += 1; },
    review => { review.insertions[0].index = -1; },
    review => { review.insertions[0].index = 99; },
    review => { review.insertions.push(structuredClone(review.insertions[0])); },
    review => { review.insertions[0].nodes = []; },
    review => { review.insertions[0].nodes[0].tag = null; },
    review => { review.insertions[0].nodes[0].rect = [0, 0, -1, 40]; },
    review => { review.insertions[0].nodes[0].rect = [0, 0, 390, Infinity]; },
    review => { review.insertions = []; },
  ]) {
    const reviews = structuredClone(contentReviewed); edit(reviews[settingsKey]);
    assert.throws(() => compareDefaultView(settingsKey, contentChanged(), settingsExpected, reviews));
  }
  assert.throws(() => compareDefaultView(settingsKey, settingsExpected, settingsExpected, contentReviewed), /remove the review/);
});

test('reviewed trailing empty-state nodes require an exact end anchor and full snapshot', () => {
  const reviews = structuredClone(settingsReviewed);
  reviews[settingsKey].insertions = [{ index: settingsExpected.nodes.length, before: null, nodes: insertedNodes }];
  const value = settingsChanged(); value.nodes.push(...structuredClone(insertedNodes));
  assert.equal(compareDefaultView(settingsKey, value, settingsExpected, reviews), 'reviewed');
  for (const edit of [
    actual => { actual.nodes.at(-1).rect[3] += 1; },
    actual => { actual.nodes.at(-1).padding = '24px'; },
    actual => { actual.nodes.push(structuredClone(insertedNodes[0])); },
    actual => { actual.nodes.pop(); },
    actual => { actual.tokens['--color-bg-pane'] = '#000000'; },
  ]) {
    const actual = structuredClone(value); edit(actual);
    assert.throws(() => compareDefaultView(settingsKey, actual, settingsExpected, reviews));
  }
  reviews[settingsKey].insertions[0].before = settingsExpected.nodes.at(-1);
  assert.throws(() => compareDefaultView(settingsKey, value, settingsExpected, reviews), /pinned insertion anchor/);
});

const redesigned = { [key]: { reason: 'Paper v3 redesign of this view.', reference: 'docs/design/paper/build/pb-p-app/references/bot-activity-390-light.png', nodes: changed().nodes } };
test('a reviewed node snapshot accepts exactly its recorded nodes', () => {
  assert.equal(compareDefaultView(key, changed(), expected, redesigned), 'reviewed');
});
test('a reviewed node snapshot rejects any other node change', () => {
  const value = changed(); value.nodes[1].font = '16px serif';
  assert.throws(() => compareDefaultView(key, value, expected, redesigned), /exact reviewed node snapshot/);
});
test('a reviewed node snapshot keeps the tokens pinned', () => {
  const value = changed(); value.tokens['--color-bg-pane'] = '#000000';
  assert.throws(() => compareDefaultView(key, value, expected, redesigned), /token maps/);
});
test('a reviewed node snapshot needs its Paper reference', () => {
  const review = { [key]: { ...redesigned[key], reference: '' } };
  assert.throws(() => compareDefaultView(key, changed(), expected, review), /Paper reference/);
});
