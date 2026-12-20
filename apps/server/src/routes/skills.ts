import { serverSkillToggleSchema, skillInputSchema, skillsQuerySchema, skillTemplateActionSchema } from '@hearth/shared';
import { Hono } from 'hono';
import { type AppDeps, type AppEnv, requireAdmin } from '../http/context.ts';
import { notFound } from '../http/errors.ts';
import {
  addServerSkill,
  addSkill,
  listServerSkills,
  listSkills,
  removeServerSkill,
  removeSkill,
  setServerSkillEnabled,
  settleTemplate,
  updateServerSkill,
  updateSkill,
} from '../services/skills.ts';

/**
 * The signed-in user's skills (`/api/skills`): instructions for kinds of
 * tasks that chats load when a request fits. Only the user writes them;
 * the admin's skills for every account the user only switches on or off.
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
    .put('/server/:id', async (c) => {
      const { enabled } = serverSkillToggleSchema.parse(await c.req.json());
      const skill = await setServerSkillEnabled(db, c.get('user').id, c.req.param('id'), enabled);
      if (!skill) {
        throw notFound('Skill');
      }
      return c.json(skill);
    })
    .put('/:id', async (c) => {
      const input = skillInputSchema.parse(await c.req.json());
      const skill = await updateSkill(db, c.get('user').id, c.req.param('id'), input);
      if (!skill) {
        throw notFound('Skill');
      }
      return c.json(skill);
    })
    .post('/:id/template', async (c) => {
      const { action } = skillTemplateActionSchema.parse(await c.req.json());
      const skill = await settleTemplate(db, c.get('user').id, c.req.param('id'), action);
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

/**
 * The admin's skills for every account (`/api/admin/skills`). A change
 * reaches every chat from its next message on.
 *
 * @param deps - Application dependencies.
 * @returns Router to mount under `/api/admin/skills`.
 */
export function adminSkillRoutes(deps: AppDeps) {
  const { db } = deps.database;
  return new Hono<AppEnv>()
    .use(requireAdmin())
    .get('/', async (c) => c.json(await listServerSkills(db)))
    .post('/', async (c) => {
      const input = skillInputSchema.parse(await c.req.json());
      return c.json(await addServerSkill(db, input), 201);
    })
    .put('/:id', async (c) => {
      const input = skillInputSchema.parse(await c.req.json());
      const skill = await updateServerSkill(db, c.req.param('id'), input);
      if (!skill) {
        throw notFound('Skill');
      }
      return c.json(skill);
    })
    .delete('/:id', async (c) => {
      if (!(await removeServerSkill(db, c.req.param('id')))) {
        throw notFound('Skill');
      }
      return c.body(null, 204);
    });
}
