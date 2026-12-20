import {
  type ArtifactSummary,
  type Flashcard,
  type FlashcardDeck,
  type FlashcardInput,
  type FlashcardReview,
  MAX_ARTIFACTS,
  MAX_FLASHCARD_BOX,
  type UpdateDeckInput,
} from '@hearth/shared';
import type { Kysely, Selectable } from 'kysely';
import { v7 as uuidv7 } from 'uuid';
import type { ArtifactTable, DB } from '../db/schema.ts';
import { HttpError, notFound } from '../http/errors.ts';

/** What a deck stores in `artifact.data`. */
interface DeckData {
  cards: Flashcard[];
}

function deckData(row: Selectable<ArtifactTable>): DeckData {
  try {
    const parsed = JSON.parse(row.data) as Partial<DeckData>;
    return { cards: Array.isArray(parsed.cards) ? parsed.cards : [] };
  } catch {
    return { cards: [] };
  }
}

function toDeck(row: Selectable<ArtifactTable>): FlashcardDeck {
  return {
    id: row.id,
    kind: 'flashcards',
    title: row.title,
    conversationId: row.conversationId,
    cards: deckData(row).cards,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  };
}

function toSummary(row: Selectable<ArtifactTable>): ArtifactSummary {
  const { cards } = deckData(row);
  return {
    id: row.id,
    kind: 'flashcards',
    title: row.title,
    conversationId: row.conversationId,
    count: cards.length,
    learned: cards.filter((card) => card.box >= MAX_FLASHCARD_BOX).length,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  };
}

/**
 * The new list of cards: cards with a known id, or else the same front,
 * keep their progress; the others start new.
 */
function mergeCards(old: readonly Flashcard[], next: readonly FlashcardInput[]): Flashcard[] {
  const byId = new Map(old.map((card) => [card.id, card]));
  const byFront = new Map(old.map((card) => [card.front.trim(), card]));
  const used = new Set<string>();
  return next.map((input) => {
    const known = (input.id ? byId.get(input.id) : undefined) ?? byFront.get(input.front.trim());
    if (known && !used.has(known.id)) {
      used.add(known.id);
      return { ...known, front: input.front, back: input.back };
    }
    return { id: uuidv7(), front: input.front, back: input.back, box: 0, seenAt: null };
  });
}

/**
 * The user's artifacts, newest change first.
 *
 * @param db - Database.
 * @param userId - Whose.
 * @returns Them for lists.
 */
export async function listArtifacts(db: Kysely<DB>, userId: string): Promise<ArtifactSummary[]> {
  const rows = await db.selectFrom('artifact').selectAll().where('userId', '=', userId).orderBy('updatedAt', 'desc').execute();
  return rows.map(toSummary);
}

async function deckRow(db: Kysely<DB>, userId: string, id: string): Promise<Selectable<ArtifactTable>> {
  const row = await db.selectFrom('artifact').selectAll().where('id', '=', id).where('userId', '=', userId).executeTakeFirst();
  if (!row || row.kind !== 'flashcards') {
    throw notFound('Artifact');
  }
  return row;
}

/**
 * A deck of the user.
 *
 * @param db - Database.
 * @param userId - Whose.
 * @param id - The deck.
 * @returns It with its cards.
 * @throws {HttpError} 404 when the user has no such deck.
 */
export async function getDeck(db: Kysely<DB>, userId: string, id: string): Promise<FlashcardDeck> {
  return toDeck(await deckRow(db, userId, id));
}

/**
 * Saves a deck a chat model wrote: a new one, or the cards of one it wrote
 * earlier in the same chat (`deck`), keeping the progress of cards that stay.
 *
 * @param db - Database.
 * @param input - Owner, chat, title, cards and the deck to replace.
 * @returns The deck.
 * @throws {HttpError} 404 when `deck` is not a deck of this chat; 409 at the limit.
 */
export async function saveDeck(
  db: Kysely<DB>,
  input: { userId: string; conversationId: string; title: string; cards: FlashcardInput[]; deck?: string | undefined },
): Promise<FlashcardDeck> {
  const now = Date.now();
  if (input.deck) {
    const row = await deckRow(db, input.userId, input.deck);
    // A model only changes decks of its own chat.
    if (row.conversationId !== input.conversationId) {
      throw notFound('Artifact');
    }
    const cards = mergeCards(deckData(row).cards, input.cards);
    await db
      .updateTable('artifact')
      .set({ title: input.title, data: JSON.stringify({ cards } satisfies DeckData), updatedAt: now })
      .where('id', '=', row.id)
      .execute();
    return getDeck(db, input.userId, row.id);
  }
  const count = await db.selectFrom('artifact').select((eb) => eb.fn.countAll<string | number>().as('n')).where('userId', '=', input.userId).executeTakeFirst();
  if (Number(count?.n ?? 0) >= MAX_ARTIFACTS) {
    throw new HttpError(409, 'artifact_limit', 'Too many artifacts');
  }
  const id = uuidv7();
  await db
    .insertInto('artifact')
    .values({
      id,
      userId: input.userId,
      conversationId: input.conversationId,
      kind: 'flashcards',
      title: input.title,
      data: JSON.stringify({ cards: mergeCards([], input.cards) } satisfies DeckData),
      createdAt: now,
      updatedAt: now,
    })
    .execute();
  return getDeck(db, input.userId, id);
}

/**
 * Changes a deck by hand: its title, its cards, or both.
 *
 * @param db - Database.
 * @param userId - Whose.
 * @param id - The deck.
 * @param change - What changes.
 * @returns The deck.
 */
export async function updateDeck(db: Kysely<DB>, userId: string, id: string, change: UpdateDeckInput): Promise<FlashcardDeck> {
  const row = await deckRow(db, userId, id);
  const cards = change.cards ? mergeCards(deckData(row).cards, change.cards) : deckData(row).cards;
  await db
    .updateTable('artifact')
    .set({ title: change.title ?? row.title, data: JSON.stringify({ cards } satisfies DeckData), updatedAt: Date.now() })
    .where('id', '=', id)
    .execute();
  return getDeck(db, userId, id);
}

/**
 * Records an answer while studying: "knew it" moves the card one stage up,
 * "did not know" back to the first.
 *
 * @param db - Database.
 * @param userId - Whose.
 * @param id - The deck.
 * @param review - The card and the answer.
 * @returns The card as it is now.
 * @throws {HttpError} 404 when the deck has no such card.
 */
export async function reviewCard(db: Kysely<DB>, userId: string, id: string, review: FlashcardReview): Promise<Flashcard> {
  const row = await deckRow(db, userId, id);
  const { cards } = deckData(row);
  const index = cards.findIndex((card) => card.id === review.card);
  const card = cards[index];
  if (!card) {
    throw notFound('Card');
  }
  const next: Flashcard = { ...card, box: review.known ? Math.min(MAX_FLASHCARD_BOX, card.box + 1) : 0, seenAt: Date.now() };
  cards[index] = next;
  // Studying is no change of the deck: the list keeps its order.
  await db
    .updateTable('artifact')
    .set({ data: JSON.stringify({ cards } satisfies DeckData) })
    .where('id', '=', id)
    .execute();
  return next;
}

/**
 * Sets every card of a deck back to the first stage.
 *
 * @param db - Database.
 * @param userId - Whose.
 * @param id - The deck.
 * @returns The deck.
 */
export async function resetDeck(db: Kysely<DB>, userId: string, id: string): Promise<FlashcardDeck> {
  const row = await deckRow(db, userId, id);
  const cards = deckData(row).cards.map((card) => ({ ...card, box: 0, seenAt: null }));
  await db
    .updateTable('artifact')
    .set({ data: JSON.stringify({ cards } satisfies DeckData) })
    .where('id', '=', id)
    .execute();
  return getDeck(db, userId, id);
}

/**
 * Deletes an artifact of the user.
 *
 * @param db - Database.
 * @param userId - Whose.
 * @param id - Which.
 * @throws {HttpError} 404 when the user has no such artifact.
 */
export async function removeArtifact(db: Kysely<DB>, userId: string, id: string): Promise<void> {
  const result = await db.deleteFrom('artifact').where('id', '=', id).where('userId', '=', userId).executeTakeFirst();
  if (Number(result.numDeletedRows) === 0) {
    throw notFound('Artifact');
  }
}
