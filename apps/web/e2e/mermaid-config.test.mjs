// Mermaid diagrams in model output draw labels as SVG text and forbid
// forms, links and popovers (src/features/chat/mermaid-config.ts):
//   node --test apps/web/e2e/mermaid-config.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MERMAID_CONFIG } from '../src/features/chat/mermaid-config.ts';

test('labels are no HTML, and HTML that gets in cannot ask for input', () => {
  // Security review 1.12., finding 34.
  assert.equal(MERMAID_CONFIG.htmlLabels, false);
  assert.equal(MERMAID_CONFIG.flowchart.htmlLabels, false);
  assert.equal(MERMAID_CONFIG.securityLevel, 'strict');
  for (const tag of ['form', 'input', 'button', 'a', 'dialog']) {
    assert.ok(MERMAID_CONFIG.dompurifyConfig.FORBID_TAGS.includes(tag), tag);
  }
  for (const attribute of ['popover', 'action', 'formaction']) {
    assert.ok(MERMAID_CONFIG.dompurifyConfig.FORBID_ATTR.includes(attribute), attribute);
  }
});

test('a directive in the diagram cannot turn HTML labels or styles back on', () => {
  // Second security review 3.12., finding 9.
  for (const key of ['htmlLabels', 'flowchart', 'dompurifyConfig', 'themeCSS', 'securityLevel']) {
    assert.ok(MERMAID_CONFIG.secure.includes(key), key);
  }
});
