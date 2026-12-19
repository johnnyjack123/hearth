import { skillInputSchema, skillsQuerySchema } from '@hearth/shared';
import { Hono } from 'hono';
import type { AppDeps, AppEnv } from '../http/context.ts';
import { notFound } from '../http/errors.ts';
import { addSkill, listSkills, removeSkill, updateSkill } from '../services/skills.ts';

/**
 * The signed-in user's skills (`/api/skills`): instructions for kinds of
 * tasks that chats load when a request fits. Only the user writes them.
 * Mounted behind {@link requireUser}.
 *
 * @param deps - Application dependencies.
 * @returns Router to mount under `/api/skills`.
 */
export function skillRoutes(deps: AppDeps) {
  const { db } = deps.database;
  return new Hono<AppEnv>()
    .get('/', async (c) => {
      const { lang } = skillsQuerySchema.parse({ lang: c.req.query('lang') });
      return c.json(await listSkills(db, c.get('user').id, lang));
    })
    .post('/', async (c) => {
      const input = skillInputSchema.parse(await c.req.json());
      return c.json(await addSkill(db, c.get('user').id, input), 201);
    })
    .put('/:id', async (c) => {
      const input = skillInputSchema.parse(await c.req.json());
      const skill = await updateSkill(db, c.get('user').id, c.req.param('id'), input);
      if (!skill) {
        throw notFound('Skill');
      }
      return c.json(skill);
    })
    .delete('/:id', async (c) => {
      if (!(await removeSkill(db, c.get('user').id, c.req.param('id')))) {
        throw notFound('Skill');
      }
      return c.body(null, 204);
    });
}
