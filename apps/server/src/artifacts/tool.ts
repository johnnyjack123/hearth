import { MAX_ARTIFACT_TITLE_CHARS, MAX_FLASHCARD_CHARS, MAX_FLASHCARDS } from '@hearth/shared';
import { tool } from 'ai';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import type { DB } from '../db/schema.ts';
import { HttpError } from '../http/errors.ts';
import { saveDeck } from '../services/artifacts.ts';

/** What the model and the chat read when a deck could not be saved. */
export class FlashcardsError extends Error {}

/** Name of the flashcard tool of chat models. */
export const FLASHCARDS_TOOL = 'flashcards';

const DESCRIPTION =
  'Saves flashcards as a deck the user studies in Hearth (flip a card, then "knew it" or "did not") ' +
  'and exports to Anki, Obsidian Spaced Repetition or Markdown. Use it whenever the user wants flashcards or cards to learn; ' +
  'afterwards say briefly what the deck covers, without writing the cards out again. ' +
  'One card, one fact: a clear question on the front, a short, complete answer on the back. ' +
  'Formulas as \\(…\\) inline and \\[…\\] displayed, valid LaTeX only. ' +
  'To change or extend a deck from this chat, call it again with the deck id it returned and the whole new list of cards.';

/**
 * Part of the system prompt whenever the tool exists, so it stays the same
 * for the whole chat.
 */
export const FLASHCARDS_INSTRUCTIONS =
  'When the user wants flashcards, save them with the flashcards tool instead of writing them out as text.';

const side = (what: string) => z.string().trim().min(1).max(MAX_FLASHCARD_CHARS).describe(what);

const inputSchema = z.object({
  title: z.string().trim().min(1).max(MAX_ARTIFACT_TITLE_CHARS).describe('Short title of the deck, e.g. its topic'),
  cards: z
    .array(z.object({ front: side('The question'), back: side('The answer') }))
    .min(1)
    .max(MAX_FLASHCARDS)
    .describe('All cards of the deck, in a sensible order'),
  deck: z.string().trim().min(1).max(64).optional().describe('Id of a deck saved earlier in this chat, to replace its cards'),
});

/** What the tool returns, stored in the chat. */
export interface FlashcardsOutput {
  /** The deck's id. */
  deck: string;
  title: string;
  /** Cards in it. */
  count: number;
}

/**
 * The model's line for a saved deck.
 *
 * @param output - The tool's output.
 * @returns The text.
 */
export function flashcardsText(output: FlashcardsOutput): string {
  return `Saved the deck "${output.title}" with ${output.count} cards (deck id ${output.deck}). The user studies and exports it in Hearth; do not write the cards out again.`;
}

/**
 * The flashcard tool of ordinary chats: saves the deck as an artifact of
 * the user, linked to the chat.
 *
 * @param db - Database.
 * @param userId - Whose decks.
 * @param conversationId - The chat; a deck id from another chat is refused.
 * @returns The tool.
 */
export function createFlashcardsTool(db: Kysely<DB>, userId: string, conversationId: string) {
  return tool({
    description: DESCRIPTION,
    inputSchema,
    execute: async ({ title, cards, deck }): Promise<FlashcardsOutput> => {
      try {
        const saved = await saveDeck(db, { userId, conversationId, title, cards, deck });
        return { deck: saved.id, title: saved.title, count: saved.cards.length };
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) {
          throw new FlashcardsError(`There is no deck "${deck ?? ''}" from this chat. Leave deck out to save a new one.`);
        }
        if (error instanceof HttpError && error.code === 'artifact_limit') {
          throw new FlashcardsError('The user has too many decks. Ask them to delete some under Artifacts.');
        }
        throw error;
      }
    },
    toModelOutput: ({ output }) => ({ type: 'text', value: flashcardsText(output) }),
  });
}
