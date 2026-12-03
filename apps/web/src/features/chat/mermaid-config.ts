import type { MermaidConfig } from '@streamdown/mermaid';

/**
 * Mermaid settings for diagrams in model output. Labels as SVG text, not
 * HTML: with HTML labels, the default DOMPurify of Mermaid let forms, input
 * fields, links and `popover` through, and a label could show a fake
 * sign-in form inside the app (security review 1.12., finding 34). Should
 * HTML get in anyway, the tags and attributes for that are forbidden.
 */
export const MERMAID_CONFIG: MermaidConfig = {
  htmlLabels: false,
  flowchart: { htmlLabels: false },
  securityLevel: 'strict',
  // A diagram's `%%{init: …}%%` may not change these: it turned HTML
  // labels back on, and `<style>` from model output then restyled the whole
  // app (second review 3.12., finding 9).
  secure: [
    'secure',
    'securityLevel',
    'startOnLoad',
    'maxTextSize',
    'maxEdges',
    'htmlLabels',
    'flowchart',
    'dompurifyConfig',
    'themeCSS',
    'themeVariables',
    'fontFamily',
    'altFontFamily',
  ],
  dompurifyConfig: {
    FORBID_TAGS: ['form', 'input', 'button', 'textarea', 'select', 'option', 'dialog', 'a', 'iframe', 'object', 'embed', 'base'],
    FORBID_ATTR: ['popover', 'popovertarget', 'action', 'formaction'],
  },
};
