import {
  type Flashcard,
  type FlashcardDeck,
  MAX_ARTIFACT_TITLE_CHARS,
  MAX_FLASHCARD_BOX,
  MAX_FLASHCARD_CHARS,
  withBackslashMath,
} from '@hearth/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { motion } from 'motion/react';
import { Check, CircleCheck, Ellipsis, GraduationCap, Layers, Pencil, Plus, RotateCcw, Trash2, X } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button.tsx';
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.tsx';
import { Badge, Card, EmptyState, ProgressBar, Separator, Skeleton } from '@/components/ui/display.tsx';
import { Field } from '@/components/ui/field.tsx';
import { Input, Textarea } from '@/components/ui/input.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/menu.tsx';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs.tsx';
import { api, errorMessage } from '@/lib/api.ts';
import { fade } from '@/lib/motion.ts';
import { useT } from '@/lib/preferences.tsx';
import { queryKeys, useDeck } from '@/lib/queries.ts';
import { Markdown } from '../chat/markdown.tsx';
import { Page } from '../shell/page.tsx';
import { DeckExportMenu } from './export-menu.tsx';

/**
 * A flashcard deck (`/artifacts/:id`): study it card by card, or read and
 * edit its cards; export, rename, reset and delete it from the header.
 *
 * @returns The page.
 */
export function DeckPage() {
  const t = useT();
  const { artifactId } = useParams({ from: '/app/artifacts/$artifactId' });
  const deck = useDeck(artifactId);
  const [tab, setTab] = useState('study');

  if (deck.isPending) {
    return (
      <Page title={<Skeleton className="h-8 w-64" />}>
        <Skeleton className="h-72 w-full rounded-2xl" />
      </Page>
    );
  }
  if (!deck.data) {
    return (
      <Page title={t('artifacts.flashcards')}>
        <EmptyState
          icon={<Layers />}
          title={t('artifacts.notFound')}
          action={
            <Button variant="outline" asChild>
              <Link to="/artifacts">{t('artifacts.back')}</Link>
            </Button>
          }
        />
      </Page>
    );
  }
  const data = deck.data;
  const learned = data.cards.filter((card) => card.box >= MAX_FLASHCARD_BOX).length;

  return (
    <Page
      title={data.title}
      description={
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span>{t('artifacts.cards', { count: data.cards.length })}</span>
          <span aria-hidden="true">·</span>
          <span>{t('artifacts.learned', { learned, count: data.cards.length })}</span>
          <span aria-hidden="true">·</span>
          {data.conversationId ? (
            <Link to="/c/$conversationId" params={{ conversationId: data.conversationId }} className="text-primary underline-offset-4 hover:underline">
              {t('artifacts.fromChat')}
            </Link>
          ) : (
            <span>{t('artifacts.chatGone')}</span>
          )}
        </span>
      }
      actions={
        <div className="flex items-center gap-2">
          <DeckExportMenu deckId={data.id} />
          <DeckMenu deck={data} />
        </div>
      }
    >
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList className="mb-6">
          <TabsTrigger value="study">
            <GraduationCap />
            {t('artifacts.study')}
          </TabsTrigger>
          <TabsTrigger value="cards">
            <Layers />
            {t('artifacts.cardsTab')}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="study">
          {/* A changed deck starts a new session; answers do not change it. */}
          <StudySession key={`${data.id}:${data.updatedAt}`} deck={data} active={tab === 'study'} />
        </TabsContent>
        <TabsContent value="cards">
          <CardList deck={data} />
        </TabsContent>
      </Tabs>
    </Page>
  );
}

/**
 * One side of a card as Markdown. Models and imports often write formulas
 * as `$…$`, which the chat's renderer leaves alone (prices); the backslash
 * form renders.
 */
function CardSide({ text }: { text: string }) {
  return <Markdown animating={false}>{withBackslashMath(text)}</Markdown>;
}

/** Where a study session stands. */
interface Session {
  /** The cards of this round, in the order they come. */
  queue: Flashcard[];
  index: number;
  flipped: boolean;
  round: number;
  /** Cards missed in this round; they come again in the next. */
  missed: Flashcard[];
  /** Cards missed at least once in the session, for "only the missed ones". */
  wrong: Flashcard[];
  /** Cards of the first round. */
  total: number;
  /** Cards missed in the first round. */
  firstMissed: number;
  done: boolean;
}

/** Lower stages first, so what the user knows least comes first; within one stage at random. */
function order(cards: readonly Flashcard[]): Flashcard[] {
  return cards
    .map((card) => ({ card, draw: Math.random() }))
    .sort((a, b) => a.card.box - b.card.box || a.draw - b.draw)
    .map(({ card }) => card);
}

function startSession(cards: readonly Flashcard[]): Session {
  return { queue: order(cards), index: 0, flipped: false, round: 1, missed: [], wrong: [], total: cards.length, firstMissed: 0, done: false };
}

/** Whether a key press belongs to a field or a dialog rather than to studying. */
function elsewhere(event: KeyboardEvent): boolean {
  const target = event.target as HTMLElement | null;
  return (
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    target?.closest('input, textarea, select, [contenteditable=true], [role=dialog], [role=menu]') != null
  );
}

/**
 * Studying a deck: a card shows its question, the user turns it and says
 * whether they knew the answer. Missed cards come again in the next round
 * until every card was known once. Each answer moves the card's stage on
 * the server.
 */
function StudySession({ deck, active }: { deck: FlashcardDeck; active: boolean }) {
  const t = useT();
  const queryClient = useQueryClient();
  const [session, setSession] = useState(() => startSession(deck.cards));
  const card = session.queue[session.index];

  function flip() {
    setSession((current) => ({ ...current, flipped: true }));
  }

  function answer(known: boolean) {
    if (!card || !session.flipped) {
      return;
    }
    api.artifacts.review(deck.id, { card: card.id, known }).then(
      () => void queryClient.invalidateQueries({ queryKey: queryKeys.artifacts, exact: true }),
      (error: unknown) => toast.error(errorMessage(t, error)),
    );
    setSession((current) => {
      const missed = known ? current.missed : [...current.missed, card];
      const wrong = known || current.wrong.some((item) => item.id === card.id) ? current.wrong : [...current.wrong, card];
      const firstMissed = current.round === 1 && !known ? current.firstMissed + 1 : current.firstMissed;
      if (current.index + 1 < current.queue.length) {
        return { ...current, index: current.index + 1, flipped: false, missed, wrong, firstMissed };
      }
      if (missed.length > 0) {
        return { ...current, queue: order(missed), index: 0, flipped: false, round: current.round + 1, missed: [], wrong, firstMissed };
      }
      return { ...current, flipped: false, missed: [], wrong, firstMissed, done: true };
    });
  }

  useEffect(() => {
    if (!active || session.done) {
      return undefined;
    }
    function onKey(event: KeyboardEvent) {
      if (elsewhere(event)) {
        return;
      }
      if ((event.key === ' ' || event.key === 'Enter') && !session.flipped) {
        event.preventDefault();
        flip();
      } else if ((event.key === '1' || event.key === 'ArrowLeft') && session.flipped) {
        event.preventDefault();
        answer(false);
      } else if ((event.key === '2' || event.key === 'ArrowRight') && session.flipped) {
        event.preventDefault();
        answer(true);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  if (session.done || !card) {
    return (
      <Card data-study-done="" className="flex flex-col items-center gap-4 p-8 text-center">
        <CircleCheck className="size-10 text-success" aria-hidden="true" />
        <div className="flex flex-col gap-1">
          <h2 className="text-lg font-semibold text-foreground">{t('artifacts.doneTitle')}</h2>
          <p className="text-sm text-muted-foreground">
            {session.firstMissed === 0 ? t('artifacts.doneAll') : t('artifacts.doneBody', { known: session.total - session.firstMissed, total: session.total })}
          </p>
        </div>
        <div className="flex flex-wrap justify-center gap-2">
          {session.wrong.length > 0 ? (
            <Button variant="primary" onClick={() => setSession(startSession(session.wrong))}>
              <RotateCcw />
              {t('artifacts.againMissed')}
            </Button>
          ) : null}
          <Button variant={session.wrong.length > 0 ? 'outline' : 'primary'} onClick={() => setSession(startSession(deck.cards))}>
            <RotateCcw />
            {t('artifacts.again')}
          </Button>
        </div>
      </Card>
    );
  }

  return (
    <div data-study="" className="mx-auto flex w-full max-w-2xl flex-col gap-4">
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span data-study-position="">
          {session.round > 1 ? `${t('artifacts.round', { n: session.round })} · ` : ''}
          {t('artifacts.position', { n: session.index + 1, total: session.queue.length })}
        </span>
        <span>{card.box === 0 ? t('artifacts.stageNew') : t('artifacts.stage', { box: card.box, max: MAX_FLASHCARD_BOX })}</span>
      </div>
      <ProgressBar value={session.index} max={session.queue.length} label={t('artifacts.position', { n: session.index + 1, total: session.queue.length })} />
      {session.round > 1 && session.index === 0 ? <p className="text-sm text-muted-foreground">{t('artifacts.roundHint')}</p> : null}
      {/* Clicking the card turns it too; the button below is the way for keyboards. */}
      <div
        data-study-card={session.flipped ? 'back' : 'front'}
        onClick={() => !session.flipped && flip()}
        className="flex min-h-64 cursor-default flex-col gap-4 rounded-2xl bg-card p-6 shadow-elevation-2 ring-1 ring-border"
      >
        <span className="text-xs font-medium text-muted-foreground">{t('artifacts.question')}</span>
        <div className="text-lg text-foreground">
          <CardSide text={card.front} />
        </div>
        {session.flipped ? (
          <motion.div variants={fade} initial="initial" animate="animate" className="flex flex-col gap-2 border-t border-border pt-4">
            <span className="text-xs font-medium text-muted-foreground">{t('artifacts.answer')}</span>
            <div className="text-foreground">
              <CardSide text={card.back} />
            </div>
          </motion.div>
        ) : null}
      </div>
      {session.flipped ? (
        <div className="grid grid-cols-2 gap-2">
          <Button variant="outline" size="lg" onClick={() => answer(false)} data-answer="no">
            <X />
            {t('artifacts.didNot')}
          </Button>
          <Button variant="primary" size="lg" onClick={() => answer(true)} data-answer="yes">
            <Check />
            {t('artifacts.knew')}
          </Button>
        </div>
      ) : (
        <Button variant="primary" size="lg" onClick={flip} data-flip="">
          {t('artifacts.showAnswer')}
        </Button>
      )}
      <p className="text-center text-xs text-muted-foreground pointer-coarse:hidden">{t('artifacts.keys')}</p>
    </div>
  );
}

/** The cards of a deck to read and edit; every change saves the whole list, so ids and progress stay. */
function CardList({ deck }: { deck: FlashcardDeck }) {
  const t = useT();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<{ index: number | null } | null>(null);
  const [deleting, setDeleting] = useState<number | null>(null);

  async function save(cards: { id?: string; front: string; back: string }[]) {
    const saved = await api.artifacts.update(deck.id, { cards });
    queryClient.setQueryData(queryKeys.artifact(deck.id), saved);
    void queryClient.invalidateQueries({ queryKey: queryKeys.artifacts, exact: true });
  }

  const current = (): { id?: string; front: string; back: string }[] => deck.cards.map((card) => ({ id: card.id, front: card.front, back: card.back }));

  async function remove(index: number) {
    try {
      await save(current().filter((_, at) => at !== index));
    } catch (error) {
      toast.error(errorMessage(t, error));
      throw error;
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex justify-end">
        <Button variant="outline" onClick={() => setEditing({ index: null })} data-add-card="">
          <Plus />
          {t('artifacts.addCard')}
        </Button>
      </div>
      <Card>
        <ol>
          {deck.cards.map((card, index) => (
            <li key={card.id} data-card-row={index + 1}>
              {index > 0 ? <Separator /> : null}
              <div className="flex items-start gap-3 p-4">
                <span className="mt-0.5 w-6 shrink-0 text-end text-xs tabular-nums text-muted-foreground">{index + 1}</span>
                <div className="flex min-w-0 flex-1 flex-col gap-2 text-sm">
                  <div className="text-foreground">
                    <CardSide text={card.front} />
                  </div>
                  <div className="text-muted-foreground">
                    <CardSide text={card.back} />
                  </div>
                </div>
                <Badge className="shrink-0">{card.box === 0 ? t('artifacts.stageNew') : t('artifacts.stage', { box: card.box, max: MAX_FLASHCARD_BOX })}</Badge>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon-sm" aria-label={t('common.moreActions')}>
                      <Ellipsis />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => setEditing({ index })}>
                      <Pencil />
                      {t('artifacts.editCard')}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      destructive
                      onSelect={() => (deck.cards.length > 1 ? setDeleting(index) : toast.error(t('artifacts.lastCard')))}
                    >
                      <Trash2 />
                      {t('artifacts.deleteCard')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </li>
          ))}
        </ol>
      </Card>
      <CardDialog
        open={editing !== null}
        onOpenChange={(open) => !open && setEditing(null)}
        card={editing?.index != null ? deck.cards[editing.index] : undefined}
        onSave={async (front, back) => {
          const cards = current();
          if (editing?.index != null) {
            cards[editing.index] = { ...cards[editing.index], front, back };
          } else {
            cards.push({ front, back });
          }
          await save(cards);
          toast.success(t('artifacts.saved'));
        }}
      />
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={t('artifacts.deleteCard')}
        description={deleting !== null ? (deck.cards[deleting]?.front ?? '') : ''}
        confirmLabel={t('common.delete')}
        destructive
        onConfirm={() => (deleting !== null ? remove(deleting) : Promise.resolve())}
      />
    </div>
  );
}

function CardDialog({
  open,
  onOpenChange,
  card,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  card: Flashcard | undefined;
  onSave: (front: string, back: string) => Promise<void>;
}) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{card ? t('artifacts.editCard') : t('artifacts.newCard')}</DialogTitle>
          <DialogDescription>{t('artifacts.cardHint')}</DialogDescription>
        </DialogHeader>
        {open ? <CardForm card={card} onSave={onSave} onDone={() => onOpenChange(false)} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function CardForm({ card, onSave, onDone }: { card: Flashcard | undefined; onSave: (front: string, back: string) => Promise<void>; onDone: () => void }) {
  const t = useT();
  const [front, setFront] = useState(card?.front ?? '');
  const [back, setBack] = useState(card?.back ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = front.trim() !== '' && back.trim() !== '';

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready) {
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSave(front.trim(), back.trim());
      onDone();
    } catch (caught) {
      setError(errorMessage(t, caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-5" noValidate>
      <Field label={t('artifacts.question')}>
        {(props) => (
          <Textarea {...props} name="card-front" value={front} onChange={(event) => setFront(event.target.value)} maxLength={MAX_FLASHCARD_CHARS} rows={3} />
        )}
      </Field>
      <Field label={t('artifacts.answer')}>
        {(props) => (
          <Textarea {...props} name="card-back" value={back} onChange={(event) => setBack(event.target.value)} maxLength={MAX_FLASHCARD_CHARS} rows={5} />
        )}
      </Field>
      {error ? (
        <p role="alert" className="rounded-lg bg-destructive-subtle p-3 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onDone}>
          {t('common.cancel')}
        </Button>
        <Button type="submit" variant="primary" loading={saving} disabled={!ready}>
          {t('common.save')}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Rename, reset the progress of, or delete a deck. */
function DeckMenu({ deck }: { deck: FlashcardDeck }) {
  const t = useT();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [dialog, setDialog] = useState<'rename' | 'reset' | 'delete' | null>(null);

  async function reset() {
    try {
      queryClient.setQueryData(queryKeys.artifact(deck.id), await api.artifacts.reset(deck.id));
      void queryClient.invalidateQueries({ queryKey: queryKeys.artifacts, exact: true });
    } catch (error) {
      toast.error(errorMessage(t, error));
      throw error;
    }
  }

  async function remove() {
    try {
      await api.artifacts.remove(deck.id);
      queryClient.removeQueries({ queryKey: queryKeys.artifact(deck.id), exact: true });
      await queryClient.invalidateQueries({ queryKey: queryKeys.artifacts, exact: true });
      toast.success(t('artifacts.removed'));
      await navigate({ to: '/artifacts' });
    } catch (error) {
      toast.error(errorMessage(t, error));
      throw error;
    }
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label={t('common.moreActions')}>
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => setDialog('rename')}>
            <Pencil />
            {t('artifacts.rename')}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setDialog('reset')}>
            <RotateCcw />
            {t('artifacts.reset')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem destructive onSelect={() => setDialog('delete')}>
            <Trash2 />
            {t('artifacts.remove')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <RenameDialog deck={deck} open={dialog === 'rename'} onOpenChange={(open) => !open && setDialog(null)} />
      <ConfirmDialog
        open={dialog === 'reset'}
        onOpenChange={(open) => !open && setDialog(null)}
        title={t('artifacts.resetTitle')}
        description={t('artifacts.resetBody')}
        confirmLabel={t('artifacts.reset')}
        onConfirm={reset}
      />
      <ConfirmDialog
        open={dialog === 'delete'}
        onOpenChange={(open) => !open && setDialog(null)}
        title={t('artifacts.removeTitle', { title: deck.title })}
        description={t('artifacts.removeBody')}
        confirmLabel={t('common.delete')}
        destructive
        onConfirm={remove}
      />
    </>
  );
}

function RenameDialog({ deck, open, onOpenChange }: { deck: FlashcardDeck; open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useT();
  const queryClient = useQueryClient();
  const [title, setTitle] = useState(deck.title);
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!title.trim()) {
      return;
    }
    setSaving(true);
    try {
      queryClient.setQueryData(queryKeys.artifact(deck.id), await api.artifacts.update(deck.id, { title: title.trim() }));
      void queryClient.invalidateQueries({ queryKey: queryKeys.artifacts, exact: true });
      toast.success(t('artifacts.renamed'));
      onOpenChange(false);
    } catch (error) {
      toast.error(errorMessage(t, error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setTitle(deck.title);
        }
        onOpenChange(next);
      }}
    >
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t('artifacts.renameTitle')}</DialogTitle>
        </DialogHeader>
        <form onSubmit={submit} className="flex flex-col gap-5" noValidate>
          <Input aria-label={t('artifacts.renameTitle')} value={title} onChange={(event) => setTitle(event.target.value)} maxLength={MAX_ARTIFACT_TITLE_CHARS} autoFocus />
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" variant="primary" loading={saving} disabled={!title.trim()}>
              {t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
