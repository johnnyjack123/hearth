import { flashcardReviewSchema, updateDeckSchema } from '@hearth/shared';
import { Hono } from 'hono';
import { clientSource, LiveEvents } from '../events.ts';
import type { AppDeps, AppEnv } from '../http/context.ts';
import { getDeck, listArtifacts, removeArtifact, resetDeck, reviewCard, updateDeck } from '../services/artifacts.ts';

/**
 * The signed-in user's artifacts: what chats made that lives on its own,
 * for now flashcard decks. Models create them with a tool; the user reads,
 * studies, edits and deletes them here.
 *
 * @param deps - Application dependencies.
 * @returns Router to mount under `/api/artifacts`.
 */
export function artifactRoutes(deps: AppDeps) {
  const { db } = deps.database;
  const events = deps.events ?? new LiveEvents();
  return new Hono<AppEnv>()
    .get('/', async (c) => c.json(await listArtifacts(db, c.get('user').id)))
    .get('/:id', async (c) => c.json(await getDeck(db, c.get('user').id, c.req.param('id'))))
    .patch('/:id', async (c) => {
      const deck = await updateDeck(db, c.get('user').id, c.req.param('id'), updateDeckSchema.parse(await c.req.json()));
      events.list(c.get('user').id, clientSource(c));
      return c.json(deck);
    })
    .post('/:id/review', async (c) => {
      const card = await reviewCard(db, c.get('user').id, c.req.param('id'), flashcardReviewSchema.parse(await c.req.json()));
      return c.json(card);
    })
    .post('/:id/reset', async (c) => {
      const deck = await resetDeck(db, c.get('user').id, c.req.param('id'));
      events.list(c.get('user').id, clientSource(c));
      return c.json(deck);
    })
    .delete('/:id', async (c) => {
      await removeArtifact(db, c.get('user').id, c.req.param('id'));
      events.list(c.get('user').id, clientSource(c));
      return c.body(null, 204);
    });
}
