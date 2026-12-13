// Drafts of the message box in this browser (src/lib/drafts.ts), run
// directly by Node with a stand-in for localStorage:
//   node --test apps/web/e2e/drafts.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

const store = new Map();
globalThis.localStorage = {
  get length() {
    return store.size;
  },
  key: (index) => [...store.keys()][index] ?? null,
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: (key) => store.delete(key),
};
const { clearDrafts, loadDraft, loadDraftQuote, NEW_CHAT_DRAFT, saveDraft, saveDraftQuote, setDraftAccount } = await import('../src/lib/drafts.ts');

test('drafts belong to the account that typed them', () => {
  // Security review 1.12., finding 52: the next person on a shared browser
  // saw the start page's draft of the one before.
  setDraftAccount('user-a');
  saveDraft(NEW_CHAT_DRAFT, 'Geheimer Entwurf');
  assert.equal(loadDraft(NEW_CHAT_DRAFT), 'Geheimer Entwurf');
  setDraftAccount('user-b');
  assert.equal(loadDraft(NEW_CHAT_DRAFT), '');
  saveDraft(NEW_CHAT_DRAFT, 'Von B');
  setDraftAccount('user-a');
  assert.equal(loadDraft(NEW_CHAT_DRAFT), 'Geheimer Entwurf');
  clearDrafts();
  assert.equal(store.size, 0);
});

test('a quote stays with the draft, and both go only when both are empty', () => {
  setDraftAccount('user-a');
  saveDraftQuote('chat-1', 'Die Stelle');
  assert.equal(loadDraftQuote('chat-1'), 'Die Stelle');
  assert.equal(loadDraft('chat-1'), '');
  saveDraft('chat-1', 'Warum?');
  assert.equal(loadDraftQuote('chat-1'), 'Die Stelle');
  saveDraft('chat-1', '');
  assert.equal(loadDraftQuote('chat-1'), 'Die Stelle');
  saveDraftQuote('chat-1', '');
  assert.equal(store.size, 0);
});
