import { MAX_QUOTE_CHARS } from '@hearth/shared';
import { TextQuote } from 'lucide-react';
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { Button } from '@/components/ui/button.tsx';
import { useT } from '@/lib/preferences.tsx';
import { selectionText } from '@/lib/selection-text.ts';

/** How long the button stays after the selection collapsed; a tap on it collapses the selection first. */
const HIDE_DELAY_MS = 300;
/** Room between the selection and the button. */
const GAP_PX = 8;
/** Below the selection on touch screens, past the selection handles and clear of the system's own menu above. */
const TOUCH_GAP_PX = 36;
/** Half the button's width at most, to keep it on screen. */
const HALF_WIDTH_PX = 64;

/**
 * Tidies selected text for a reply: line ends as `\n`, no blanks at the end
 * of lines, at most one empty line in a row, cut to what a message may
 * quote.
 *
 * @param text - The selected text, formulas as TeX.
 * @returns The quote, or an empty string for blank text.
 */
export function cleanQuote(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_QUOTE_CHARS);
}

interface Placement {
  /**
   * A copy of the selected range: a tap on the button collapses the
   * selection on touch screens before the click arrives.
   */
  range: Range;
  /** Centre of the button, in viewport pixels. */
  left: number;
  /** Top edge of the button, in viewport pixels. */
  top: number;
  /** Whether the button sits above the selection (then `top` is its bottom edge). */
  above: boolean;
}

function quotable(node: Node | null, container: HTMLElement): boolean {
  const element = node instanceof Element ? node : node?.parentElement;
  const block = element?.closest('[data-quotable]');
  return Boolean(block && container.contains(block));
}

function place(container: HTMLElement): Placement | null {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return null;
  }
  const range = selection.getRangeAt(0);
  if (!quotable(range.startContainer, container) || !quotable(range.endContainer, container)) {
    return null;
  }
  const text = selection.toString();
  const copy = range.cloneRange();
  const rects = [...range.getClientRects()].filter((rect) => rect.width > 0 || rect.height > 0);
  const first = rects[0];
  const last = rects[rects.length - 1];
  if (!text.trim() || !first || !last) {
    return null;
  }
  const clamp = (x: number) => Math.min(Math.max(x, HALF_WIDTH_PX + GAP_PX), window.innerWidth - HALF_WIDTH_PX - GAP_PX);
  // Touch screens show their own copy menu above a selection.
  const touch = window.matchMedia('(pointer: coarse)').matches;
  const view = container.getBoundingClientRect();
  if (!touch && first.top - GAP_PX > view.top + GAP_PX) {
    return { range: copy, left: clamp(first.left + first.width / 2), top: first.top - GAP_PX, above: true };
  }
  return { range: copy, left: clamp(last.left + last.width / 2), top: last.bottom + (touch ? TOUCH_GAP_PX : GAP_PX), above: false };
}

/**
 * A "Quote" button next to text selected in a reply (inside an element
 * with `data-quotable`); it hands the selection on as plain text with
 * formulas as TeX, see {@link cleanQuote}.
 *
 * @param props - The scrolling chat (`container`) and what to do with the quote.
 * @returns The floating button while there is a selection to quote.
 */
export function QuoteSelection({ container, onQuote }: { container: RefObject<HTMLElement | null>; onQuote: (quote: string) => void }) {
  const t = useT();
  const [placement, setPlacement] = useState<Placement | null>(null);
  const hideTimer = useRef<number | undefined>(undefined);

  const update = useCallback(() => {
    const element = container.current;
    const next = element ? place(element) : null;
    window.clearTimeout(hideTimer.current);
    if (next) {
      setPlacement(next);
    } else {
      hideTimer.current = window.setTimeout(() => setPlacement(null), HIDE_DELAY_MS);
    }
  }, [container]);

  useEffect(() => {
    document.addEventListener('selectionchange', update);
    // The chat scrolls under a fixed button.
    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    return () => {
      document.removeEventListener('selectionchange', update);
      window.removeEventListener('scroll', update, true);
      window.removeEventListener('resize', update);
      window.clearTimeout(hideTimer.current);
    };
  }, [update]);

  if (!placement) {
    return null;
  }
  return createPortal(
    <Button
      variant="outline"
      size="sm"
      data-quote-selection
      className="fixed z-40 shadow-elevation-2"
      style={{ left: placement.left, top: placement.top, translate: placement.above ? '-50% -100%' : '-50% 0' }}
      // Keeps the selection on desktop; the click still follows.
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => {
        const quote = cleanQuote(selectionText(placement.range));
        setPlacement(null);
        document.getSelection()?.removeAllRanges();
        if (quote) {
          onQuote(quote);
        }
      }}
    >
      <TextQuote aria-hidden />
      {t('chat.quote')}
    </Button>,
    document.body,
  );
}
