import { X } from 'lucide-react';
import { lazy, Suspense } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { useT } from '@/lib/preferences.tsx';
import { cn } from '@/lib/utils.ts';

const MathText = lazy(() => import('./math-text.tsx').then((module) => ({ default: module.MathText })));

/**
 * The passage of the chat a message replies to, as in a messenger: above the
 * message box while the user writes (with a way to drop it), and at the top
 * of the sent message. Formulas render as in the reply they came from.
 *
 * The box clips what it holds: a formula may move its content far away
 * (`\raisebox`), and must not cover the message or the box's buttons.
 *
 * @param props - The quoted text (formulas as TeX); `onRemove` for the
 *   message box.
 * @returns The quote.
 */
export function ReplyQuote({ text, onRemove, className }: { text: string; onRemove?: () => void; className?: string }) {
  const t = useT();
  return (
    <figure
      data-reply-quote
      className={cn('relative isolate flex min-w-0 items-start gap-1 overflow-hidden rounded-md border-s-2 border-primary', className)}
    >
      <div className="min-w-0 flex-1 py-1.5 ps-2.5 pe-2">
        {onRemove ? <figcaption className="text-xs font-medium text-primary">{t('chat.replyingTo')}</figcaption> : null}
        <blockquote
          aria-label={onRemove ? undefined : t('chat.quoted')}
          className="max-h-24 overflow-y-auto text-sm leading-6 whitespace-pre-wrap break-words [&_.katex-display]:my-1"
        >
          <Suspense fallback={text}>
            <MathText text={text} />
          </Suspense>
        </blockquote>
      </div>
      {onRemove ? (
        <Button type="button" variant="ghost" size="icon-sm" className="m-0.5 shrink-0" aria-label={t('chat.quoteRemove')} onClick={onRemove}>
          <X />
        </Button>
      ) : null}
    </figure>
  );
}
