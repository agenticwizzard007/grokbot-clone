// Fix 1205-i units: an Output card does not repeat the reply text shown right above it.
//   node --import tsx --test tests/fix-1205-i.test.mts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { outputPreview, repeatsShownText } from '../web/src/handoffs/presentation.ts';

const reply = 'I saved the launch notes as **launch-notes.md**. The release ships on Friday with the new export flow - and faster sync.\n\nSee [the notes](https://example.test/notes) for details.';

test('a summary equal to the reply, or contained in it, repeats it', () => {
  assert.equal(repeatsShownText(reply, reply), true);
  // The server summary is the first paragraph, cleaned: markdown, link targets, dashes and spacing differ.
  assert.equal(repeatsShownText('I saved the launch notes as launch-notes.md. The release ships on Friday with the new export flow, and faster sync.', reply), true);
  assert.equal(repeatsShownText('The release ships on Friday with the new export flow', reply), true);
  assert.equal(repeatsShownText('See the notes for details.', reply), true);
  assert.equal(repeatsShownText('**Checker:** QA-Temp-2\n**Passes:** 0/3', '**Loop awaiting approval**\n**Checker:** QA-Temp-2\n**Passes:** 0/3'), true);
});

test('an output with its own summary keeps it', () => {
  assert.equal(repeatsShownText('Comparison of the three plans by price, seats and support.', 'Done. The spreadsheet is attached.'), false);
  // Word boundaries: part of a word is not a repeat.
  assert.equal(repeatsShownText('ship', reply), false);
  assert.equal(repeatsShownText('notes as launch', 'the footnotes as launcher'), false);
  // A summary that adds to the reply is its own.
  assert.equal(repeatsShownText(`${reply} It also lists three open risks.`, reply), false);
  // Nothing shown, or nothing to show.
  assert.equal(repeatsShownText('Anything', undefined), false);
  assert.equal(repeatsShownText('Anything', ''), false);
  assert.equal(repeatsShownText('', reply), false);
  assert.equal(repeatsShownText(' ** ', reply), false);
});

test('the title is taken off the summary before the comparison, as the card shows it', () => {
  assert.equal(outputPreview('Launch notes', 'Launch notes: the release ships on Friday.'), 'the release ships on Friday.');
  assert.equal(repeatsShownText(outputPreview('Launch notes', 'Launch notes: the release ships on Friday.'), 'Done. The release ships on Friday.'), true);
});
