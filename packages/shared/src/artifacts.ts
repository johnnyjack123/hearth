import { z } from 'zod';

/**
 * Artifacts: things a chat made that live on their own, in the sidebar and
 * under `/artifacts`. For now only flashcard decks; the table and the list
 * take other kinds later.
 */
export const ARTIFACT_KINDS = ['flashcards'] as const;

/** One of {@link ARTIFACT_KINDS}. */
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

/** Cards in one deck at most. */
export const MAX_FLASHCARDS = 200;

/** Characters on one side of a card at most. */
export const MAX_FLASHCARD_CHARS = 2000;

/** Characters in an artifact's title at most. */
export const MAX_ARTIFACT_TITLE_CHARS = 120;

/** Decks per account at most. */
export const MAX_ARTIFACTS = 500;

/**
 * The highest learning stage of a card: each "knew it" moves it one up,
 * each "did not know" back to 0. Studying starts with the lowest.
 */
export const MAX_FLASHCARD_BOX = 5;

/** A card of a deck. */
export interface Flashcard {
  /** Stable id, kept when the deck is edited. */
  id: string;
  /** The question side; Markdown with `\(…\)` and `\[…\]` formulas. */
  front: string;
  /** The answer side. */
  back: string;
  /** Learning stage, 0 to {@link MAX_FLASHCARD_BOX}. */
  box: number;
  /** When it was last answered, epoch ms; null when never. */
  seenAt: number | null;
}

/** A flashcard deck with its cards. */
export interface FlashcardDeck {
  id: string;
  kind: 'flashcards';
  title: string;
  /** The chat it came from; null when it was deleted. */
  conversationId: string | null;
  cards: Flashcard[];
  createdAt: number;
  updatedAt: number;
}

/** An artifact in lists: the sidebar and `/artifacts`. */
export interface ArtifactSummary {
  id: string;
  kind: ArtifactKind;
  title: string;
  conversationId: string | null;
  /** Cards of a deck. */
  count: number;
  /** Cards of a deck in the highest stage. */
  learned: number;
  createdAt: number;
  updatedAt: number;
}

/** One side of a card as the user or a model writes it. */
const side = z.string().trim().min(1).max(MAX_FLASHCARD_CHARS);

/** A card as the user writes it; `id` keeps an existing card and its progress. */
export const flashcardInputSchema = z.object({ id: z.string().min(1).max(64).optional(), front: side, back: side }).strict();

/** A card as {@link flashcardInputSchema} reads it. */
export type FlashcardInput = z.infer<typeof flashcardInputSchema>;

/** A change of a deck: a new title, a new list of cards, or both. */
export const updateDeckSchema = z
  .object({
    title: z.string().trim().min(1).max(MAX_ARTIFACT_TITLE_CHARS).optional(),
    cards: z.array(flashcardInputSchema).min(1).max(MAX_FLASHCARDS).optional(),
  })
  .strict();

/** A change as {@link updateDeckSchema} reads it. */
export type UpdateDeckInput = z.infer<typeof updateDeckSchema>;

/** The answer to one card while studying. */
export const flashcardReviewSchema = z.object({ card: z.string().min(1).max(64), known: z.boolean() }).strict();

/** An answer as {@link flashcardReviewSchema} reads it. */
export type FlashcardReview = z.infer<typeof flashcardReviewSchema>;
