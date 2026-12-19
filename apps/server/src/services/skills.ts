import { createHash } from 'node:crypto';
import { MAX_SKILLS, type Skill, type SkillInput } from '@hearth/shared';
import type { Kysely, Selectable } from 'kysely';
import { v7 as uuidv7 } from 'uuid';
import type { DB, SkillTable } from '../db/schema.ts';
import { HttpError } from '../http/errors.ts';
import { builtinSkills, type SkillLang } from '../skills/builtin.ts';

/** `userSetting` key: the account got the built-in skills once. */
const SEEDED_KEY = 'skillsSeeded';

function toSkill(row: Selectable<SkillTable>): Skill {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    enabled: Number(row.enabled) === 1,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  };
}

/**
 * Gives an account the built-in skills, once: deleted ones stay deleted.
 * Two first requests at the same time store them once; the second fails on
 * the marker and finds it there.
 */
async function seed(db: Kysely<DB>, userId: string, lang: SkillLang): Promise<void> {
  const marker = () => db.selectFrom('userSetting').select('key').where('userId', '=', userId).where('key', '=', SEEDED_KEY).executeTakeFirst();
  if (await marker()) {
    return;
  }
  const now = Date.now();
  try {
    await db.transaction().execute(async (trx) => {
      await trx.insertInto('userSetting').values({ userId, key: SEEDED_KEY, value: lang, updatedAt: now }).execute();
      const taken = new Set((await trx.selectFrom('skill').select('name').where('userId', '=', userId).execute()).map((row) => row.name.toLowerCase()));
      for (const [index, skill] of builtinSkills(lang).entries()) {
        if (taken.has(skill.name.toLowerCase())) {
          continue;
        }
        await trx
          .insertInto('skill')
          .values({
            id: uuidv7(),
            userId,
            name: skill.name,
            description: skill.description,
            instructions: skill.instructions,
            enabled: skill.enabled === false ? 0 : 1,
            createdAt: now + index,
            updatedAt: now + index,
          })
          .execute();
      }
    });
  } catch (error) {
    if (!(await marker())) {
      throw error;
    }
  }
}

/**
 * The user's skills, oldest first; the first call of an account stores the
 * built-in ones in its language.
 *
 * @param db - Open database.
 * @param userId - Whose.
 * @param lang - Language for the built-in skills, if they are still to come.
 * @returns The skills.
 */
export async function listSkills(db: Kysely<DB>, userId: string, lang: SkillLang): Promise<Skill[]> {
  await seed(db, userId, lang);
  return storedSkills(db, userId);
}

async function storedSkills(db: Kysely<DB>, userId: string): Promise<Skill[]> {
  const rows = await db.selectFrom('skill').selectAll().where('userId', '=', userId).orderBy('createdAt').orderBy('id').execute();
  return rows.map(toSkill);
}

/** Rejects a name another skill of the user has, case ignored. */
function assertFreeName(skills: Skill[], name: string, except?: string): void {
  if (skills.some((skill) => skill.id !== except && skill.name.toLowerCase() === name.toLowerCase())) {
    throw new HttpError(409, 'skill_name_taken', 'Another skill has this name');
  }
}

/**
 * Stores a new skill of the user.
 *
 * @param db - Open database.
 * @param userId - Whose.
 * @param input - Checked with `skillInputSchema`.
 * @returns The skill.
 * @throws {HttpError} 409 `skill_name_taken`, or `skill_limit` at {@link MAX_SKILLS}.
 */
export async function addSkill(db: Kysely<DB>, userId: string, input: SkillInput): Promise<Skill> {
  const existing = await storedSkills(db, userId);
  assertFreeName(existing, input.name);
  if (existing.length >= MAX_SKILLS) {
    throw new HttpError(409, 'skill_limit', `At most ${MAX_SKILLS} skills`);
  }
  const now = Date.now();
  const row: Selectable<SkillTable> = {
    id: uuidv7(),
    userId,
    name: input.name,
    description: input.description,
    instructions: input.instructions,
    enabled: input.enabled === false ? 0 : 1,
    createdAt: now,
    updatedAt: now,
  };
  await db.insertInto('skill').values(row).execute();
  return toSkill(row);
}

/**
 * Replaces a skill of the user.
 *
 * @param db - Open database.
 * @param userId - Whose.
 * @param id - Skill id.
 * @param input - Checked with `skillInputSchema`.
 * @returns The skill, or null if the user has none with this id.
 * @throws {HttpError} 409 `skill_name_taken`.
 */
export async function updateSkill(db: Kysely<DB>, userId: string, id: string, input: SkillInput): Promise<Skill | null> {
  const existing = await storedSkills(db, userId);
  if (!existing.some((skill) => skill.id === id)) {
    return null;
  }
  assertFreeName(existing, input.name, id);
  await db
    .updateTable('skill')
    .set({
      name: input.name,
      description: input.description,
      instructions: input.instructions,
      enabled: input.enabled === false ? 0 : 1,
      updatedAt: Date.now(),
    })
    .where('id', '=', id)
    .where('userId', '=', userId)
    .execute();
  const row = await db.selectFrom('skill').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  return toSkill(row);
}

/**
 * Removes a skill of the user.
 *
 * @param db - Open database.
 * @param userId - Whose.
 * @param id - Skill id.
 * @returns False if the user has none with this id.
 */
export async function removeSkill(db: Kysely<DB>, userId: string, id: string): Promise<boolean> {
  const result = await db.deleteFrom('skill').where('id', '=', id).where('userId', '=', userId).executeTakeFirst();
  return Number(result.numDeletedRows) > 0;
}

/** What chats and agents get of the skills the user switched on. */
export interface SkillsContext {
  /** The skills switched on, oldest first. */
  skills: Skill[];
  /** Fingerprint; a chat sends the skills again only when it changes. Empty without skills. */
  hash: string;
  /** Names and descriptions for chat models, which load the instructions with the tool. */
  list: string;
  /** Everything for agents, which have no such tool. */
  full: string;
}

/** Fences one skill's instructions for an agent; a line of the skill cannot close it early. */
function fenced(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/~{3,}/g)].map((match) => match[0].length));
  const fence = '~'.repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

/**
 * The skills as the models read them, with a fingerprint: a chat sends them
 * again only when it changes, so its prompt stays the same for the cache.
 *
 * @param skills - The user's skills, see {@link listSkills}.
 * @returns The blocks (empty without skills switched on) and the fingerprint.
 */
export function skillsContext(skills: Skill[]): SkillsContext {
  const on = skills.filter((skill) => skill.enabled);
  if (on.length === 0) {
    return { skills: on, hash: '', list: '', full: '' };
  }
  const hash = createHash('sha256')
    .update(JSON.stringify(on.map((skill) => [skill.name, skill.description, skill.instructions])))
    .digest('hex')
    .slice(0, 16);
  const list = [
    '[Hearth skills: instructions the user set up for kinds of tasks. When a request fits one, load it with the use_skill tool ' +
      'before you answer, then follow it. Do not mention skills unless asked. This list replaces earlier skill notes.',
    ...on.map((skill) => `- ${skill.name}: ${skill.description}`),
    ']',
  ].join('\n');
  const full = [
    '[Hearth skills: instructions the user set up for kinds of tasks. When a request fits one, follow its instructions; ' +
      'they come before general habits of formatting. Do not mention skills unless asked. This replaces earlier skill notes.',
    ...on.map((skill) => `\nSkill "${skill.name}", for: ${skill.description}\n${fenced(skill.instructions)}`),
    ']',
  ].join('\n');
  return { skills: on, hash, list, full };
}

/**
 * The skills note for a new user message: the skills when they changed
 * since the chat's last message, a short line when the user switched all
 * off, nothing otherwise.
 *
 * @param lastHash - `skillsHash` of the chat's last user message that has one.
 * @param context - The skills now, see {@link skillsContext}.
 * @param form - `list` for chat models, `full` for agents.
 * @returns The note, or null.
 */
export function skillsNote(lastHash: string | undefined, context: SkillsContext, form: 'list' | 'full'): string | null {
  if ((lastHash ?? '') === context.hash) {
    return null;
  }
  return context[form] || '[Hearth skills: the user switched all skills off; earlier skill notes no longer apply.]';
}
