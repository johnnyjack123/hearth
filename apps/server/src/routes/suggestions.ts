import { suggestionsQuerySchema, type SuggestionsResponse } from '@hearth/shared';
import { Hono } from 'hono';
import type { AppDeps, AppEnv } from '../http/context.ts';
import { dailySuggestions } from '../services/suggestions.ts';

/**
 * Today's suggestions for the signed-in user's start page
 * (`GET /api/suggestions?lang=de`).
 *
 * @param deps - Application dependencies.
 * @returns Router to mount under `/api/suggestions`.
 */
export function suggestionRoutes(deps: AppDeps) {
  const { db } = deps.database;
  return new Hono<AppEnv>().get('/', async (c) => {
    const { lang } = suggestionsQuerySchema.parse({ lang: c.req.query('lang') });
    const suggestions = await dailySuggestions({ db, secretBox: deps.secretBox, llm: deps.llm, pricing: deps.pricing }, c.get('user'), lang);
    return c.json({ suggestions } satisfies SuggestionsResponse);
  });
}
