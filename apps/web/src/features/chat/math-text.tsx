import katex from 'katex';
import { useLayoutEffect, useMemo, useRef } from 'react';
import { KATEX_LIMITS, splitMath } from './math.ts';

/**
 * One formula, drawn by KaTeX straight into the DOM: KaTeX builds the nodes
 * itself, no HTML gets parsed. Commands that reach out (`\href`,
 * `\includegraphics`, HTML extensions) need KaTeX's `trust`, which stays off.
 */
function Formula({ tex, display }: { tex: string; display: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (ref.current) {
      katex.render(tex, ref.current, {
        ...KATEX_LIMITS,
        displayMode: display,
        throwOnError: false,
        // Like the Markdown renderer: broken TeX shows as quiet source.
        errorColor: 'var(--color-muted-foreground)',
      });
    }
  }, [tex, display]);
  return <span ref={ref} />;
}

/**
 * Plain text with its formulas rendered, e.g. a quoted passage. The text
 * is no Markdown; the parent decides how lines wrap (`whitespace-pre-wrap`
 * keeps them). Loaded lazily: KaTeX is large.
 *
 * @param props - The text, formulas as `\(…\)`, `\[…\]` or `$$…$$`.
 * @returns The text and formulas in order.
 */
export function MathText({ text }: { text: string }) {
  const pieces = useMemo(() => splitMath(text), [text]);
  return (
    <>
      {pieces.map((piece, index) => ('tex' in piece ? <Formula key={index} tex={piece.tex} display={piece.display} /> : <span key={index}>{piece.text}</span>))}
    </>
  );
}
