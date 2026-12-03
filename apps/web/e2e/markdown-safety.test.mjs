// What model output may do in the page beyond Streamdown's sanitizing
// (src/features/chat/markdown-safety.ts), run directly by Node:
//   node --test apps/web/e2e/markdown-safety.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rehypeNoClobber, safeImageSource } from '../src/features/chat/markdown-safety.ts';

test('raw HTML loses names and ids, footnotes keep theirs', () => {
  // Security review 1.12., finding 53: `<img name="body">` covered document.body.
  const element = (tagName, properties, children = []) => ({ type: 'element', tagName, properties, children });
  const tree = {
    type: 'root',
    children: [
      element('p', {}, [element('img', { name: 'body', src: 'x' }), element('form', { id: 'activeElement' })]),
      element('section', {}, [element('li', { id: 'user-content-fn-1' })]),
    ],
  };
  rehypeNoClobber()(tree);
  const [paragraph, section] = tree.children;
  assert.deepEqual(paragraph.children[0].properties, { src: 'x' });
  assert.deepEqual(paragraph.children[1].properties, {});
  assert.deepEqual(section.children[0].properties, { id: 'user-content-fn-1' });
});

test('images load only from the user’s files or inline', () => {
  // Security review 1.12., finding 55.
  for (const src of ['/api/files/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b', 'data:image/png;base64,iVBORw0KGgo=', 'data:image/webp;base64,UklGRg==']) {
    assert.equal(safeImageSource(src), src, src);
  }
  for (const src of [
    'https://evil.example/pixel?d=secret',
    '//evil.example/x.png',
    '/api/events',
    '/api/files/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b/../../events',
    'data:image/svg+xml;base64,PHN2Zz4=',
    'javascript:alert(1)',
    undefined,
  ]) {
    assert.equal(safeImageSource(src), null, String(src));
  }
});
