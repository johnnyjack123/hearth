// Links of a reply that point to no page the chat read or found
// (src/features/chat/citations.ts), run directly by Node:
//   node --test apps/web/e2e/citations.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pageKey, unsourcedLinks } from '../src/features/chat/citations.ts';

const known = new Map([[pageKey('https://read.example/page'), true]]);
const reply = (text) => ({ id: 'a', role: 'assistant', parts: [{ type: 'text', text }] });

test('links the chat never read are listed, also when written with references or escapes', () => {
  assert.deepEqual(unsourcedLinks(reply('Siehe [hier](https://read.example/page).'), known), []);
  assert.deepEqual(unsourcedLinks(reply('Siehe [dort](https://made.example/up).'), known), ['https://made.example/up']);
  // Security review 1.12., finding 54: Markdown reads these as the same address.
  for (const text of [
    '[weiter](https&#58;//evil.example/x?d=1)',
    '[weiter](https&#x3A;//evil.example/x?d=1)',
    '[weiter](https&colon;&sol;&sol;evil.example/x?d=1)',
    '[weiter](https\\://evil.example/x?d=1)',
  ]) {
    assert.deepEqual(unsourcedLinks(reply(text), known), ['https://evil.example/x?d=1'], text);
  }
});
