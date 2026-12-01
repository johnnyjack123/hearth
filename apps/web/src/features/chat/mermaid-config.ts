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
  dompurifyConfig: {
    FORBID_TAGS: ['form', 'input', 'button', 'textarea', 'select', 'option', 'dialog', 'a', 'iframe', 'object', 'embed', 'base'],
    FORBID_ATTR: ['popover', 'popovertarget', 'action', 'formaction'],
  },
};
