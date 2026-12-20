import { withBackslashMath } from '@hearth/shared';
import { Link } from '@tanstack/react-router';
import { CircleAlert, GalleryVerticalEnd, GraduationCap } from 'lucide-react';
import { lazy, Suspense } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { Card } from '@/components/ui/display.tsx';
import { Spinner } from '@/components/ui/spinner.tsx';
import { useT } from '@/lib/preferences.tsx';
import { useArtifacts } from '@/lib/queries.ts';
import { revealedString } from '../chat/hidden-text.ts';
import { DeckExportMenu } from './export-menu.tsx';

// KaTeX is large; the preview loads it only when a deck shows.
const MathText = lazy(() => import('../chat/math-text.tsx').then((module) => ({ default: module.MathText })));

/** Questions the card in the chat shows as a preview. */
const PREVIEW = 3;

/**
 * A deck the chat model saved, as a card in its reply: title, size, the
 * first questions, and the way to study or export it. While the model
 * still writes the cards, it says so.
 *
 * @param props - The tool part and whether the reply is still written.
 * @returns The card.
 */
export function FlashcardsCall({
  part,
  streaming,
}: {
  part: { state: string; input?: unknown; output?: unknown; errorText?: string };
  streaming: boolean;
}) {
  const t = useT();
  const artifacts = useArtifacts();
  const input = part.input as { title?: unknown; cards?: { front?: unknown }[] } | undefined;
  const output = part.output as { deck?: unknown; title?: unknown; count?: unknown } | undefined;
  const deck = typeof output?.deck === 'string' ? output.deck : null;
  const title = typeof output?.title === 'string' ? output.title : typeof input?.title === 'string' ? input.title : '';
  const cards = Array.isArray(input?.cards) ? input.cards : [];
  const count = typeof output?.count === 'number' ? output.count : cards.length;
  const failed = part.state === 'output-error';
  const running = !failed && deck === null && streaming;
  // Deleted under Artifacts since: the card says so instead of linking nowhere.
  const gone = deck !== null && artifacts.data !== undefined && !artifacts.data.some((artifact) => artifact.id === deck);

  if (failed || (deck === null && !streaming)) {
    return (
      <div data-flashcards-call="failed" className="flex min-w-0 flex-col gap-1 text-sm">
        <div className="flex items-center gap-2 text-muted-foreground">
          <GalleryVerticalEnd className="size-4 shrink-0" aria-hidden="true" />
          {t('artifacts.call.failed')}
        </div>
        {part.errorText ? (
          <p className="ms-6 flex min-w-0 items-start gap-1.5 text-xs text-destructive">
            <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span className="break-words">{revealedString(part.errorText)}</span>
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <Card data-flashcards-call={deck ?? 'running'} className="flex flex-col gap-3 p-4">
      <div className="flex min-w-0 items-center gap-3">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          {running ? <Spinner className="size-5" /> : <GalleryVerticalEnd className="size-5" aria-hidden="true" />}
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-sm font-medium text-foreground">
            {running ? t('artifacts.call.saving') : t('artifacts.call.saved', { title: revealedString(title) })}
          </span>
          <span className="text-xs text-muted-foreground">{t('artifacts.cards', { count })}</span>
        </div>
      </div>
      {cards.length > 0 ? (
        <ul className="flex flex-col gap-1 border-s-2 border-border ps-3 text-sm text-muted-foreground">
          {cards.slice(0, PREVIEW).map((card, index) => (
            // The cards have no ids while the model writes them.
            <li key={index} className="line-clamp-1 break-words">
              {typeof card.front === 'string' ? <Preview text={revealedString(card.front)} /> : null}
            </li>
          ))}
          {cards.length > PREVIEW ? <li className="text-xs">…</li> : null}
        </ul>
      ) : null}
      {deck && !gone ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" size="sm" asChild>
            <Link to="/artifacts/$artifactId" params={{ artifactId: deck }} data-study-deck="">
              <GraduationCap />
              {t('artifacts.study')}
            </Link>
          </Button>
          <DeckExportMenu deckId={deck} align="start" />
        </div>
      ) : gone ? (
        <p className="text-xs text-muted-foreground">{t('artifacts.call.gone')}</p>
      ) : null}
    </Card>
  );
}

/** A question in the preview, its formulas drawn (models write them as `$…$` or with backslashes). */
function Preview({ text }: { text: string }) {
  const math = withBackslashMath(text);
  return (
    <Suspense fallback={text}>
      <MathText text={math} />
    </Suspense>
  );
}
