/**
 * Text of a selection with every formula as its TeX source. Copying a KaTeX
 * formula otherwise gives its glyphs twice over, once from the visible
 * layer and once from the MathML for screen readers ("n1⋅n2n_1 \cdot n_2"),
 * neither of which any program reads as math.
 *
 * Inline formulas become `\(…\)`, displayed ones `\[…\]`: the delimiters of
 * LaTeX and MathJax, and this app renders both when they come back.
 */

/** Where KaTeX keeps the source it rendered, in its MathML layer. */
const TEX_SOURCE = 'annotation[encoding="application/x-tex"]';

/** The rendered formula a node is part of: the display block, else the inline formula. */
function formulaAround(node: Node | null): Element | null {
  const element = node instanceof Element ? node : (node?.parentElement ?? null);
  return element?.closest('.katex-display') ?? element?.closest('.katex') ?? null;
}

/**
 * The TeX of a rendered formula, with delimiters.
 *
 * @param formula - A `.katex` or `.katex-display` element.
 * @returns The source, or null if KaTeX did not keep it (an error).
 */
function texOf(formula: Element): string | null {
  const source = formula.querySelector(TEX_SOURCE)?.textContent?.trim();
  if (!source) {
    return null;
  }
  return formula.classList.contains('katex-display') ? `\\[${source}\\]` : `\\(${source}\\)`;
}

/**
 * A copy of what a range covers, with whole formulas as TeX. A range that
 * starts or ends inside a formula takes all of it: half a formula is no
 * formula, and its pieces of layout make no sense on their own.
 *
 * @param source - The range; it stays as it is.
 * @returns The copy, and whether it held a formula.
 */
function withTex(source: Range): { fragment: DocumentFragment; formulas: boolean; whiteSpace: string } {
  const range = source.cloneRange();
  const start = formulaAround(range.startContainer);
  const end = formulaAround(range.endContainer);
  if (start) {
    range.setStartBefore(start);
  }
  if (end) {
    range.setEndAfter(end);
  }
  const fragment = range.cloneContents();
  let formulas = false;
  // Document order: a display block comes before the formula inside it,
  // which leaves the fragment with it.
  for (const formula of fragment.querySelectorAll('.katex-display, .katex')) {
    const tex = fragment.contains(formula) ? texOf(formula) : null;
    if (!tex) {
      continue;
    }
    formulas = true;
    if (formula.classList.contains('katex-display')) {
      // A block, so it keeps its own lines in the text.
      const block = document.createElement('div');
      block.textContent = tex;
      formula.replaceWith(block);
    } else {
      formula.replaceWith(document.createTextNode(tex));
    }
  }
  // Line breaks of preformatted text (a user's message) count as lines.
  const around = range.commonAncestorContainer;
  const element = around instanceof Element ? around : around.parentElement;
  return { fragment, formulas, whiteSpace: element ? getComputedStyle(element).whiteSpace : 'normal' };
}

/**
 * Lays a fragment out out of sight, so `innerText` can tell where its lines
 * and paragraphs end (`textContent` runs all blocks together).
 */
function rendered<T>({ fragment, whiteSpace }: { fragment: DocumentFragment; whiteSpace: string }, read: (element: HTMLElement) => T): T {
  const holder = document.createElement('div');
  holder.setAttribute('aria-hidden', 'true');
  // Out of sight and layout; not a design value, so no token.
  holder.style.position = 'fixed';
  holder.style.left = '-100000px';
  holder.style.top = '0';
  holder.style.width = '600px';
  holder.style.whiteSpace = whiteSpace;
  holder.append(fragment);
  document.body.append(holder);
  try {
    return read(holder);
  } finally {
    holder.remove();
  }
}

/**
 * What a range shows, as text, with formulas as TeX.
 *
 * @param range - The selected range, e.g. a copy of the selection.
 * @returns The text, lines and paragraphs as on screen.
 */
export function selectionText(range: Range): string {
  return rendered(withTex(range), (element) => element.innerText);
}

/**
 * Makes copying text with formulas put their TeX into the clipboard, as
 * plain text and in the HTML for rich editors. Selections without a formula
 * and text fields copy as the browser does.
 */
export function installMathCopy(): void {
  document.addEventListener('copy', (event) => {
    const target = event.target;
    if (!event.clipboardData || target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      return;
    }
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      return;
    }
    const copy = withTex(selection.getRangeAt(0));
    if (!copy.formulas) {
      return;
    }
    const { text, html } = rendered(copy, (element) => ({ text: element.innerText, html: element.innerHTML }));
    event.clipboardData.setData('text/plain', text);
    event.clipboardData.setData('text/html', html);
    event.preventDefault();
  });
}
