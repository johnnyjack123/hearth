import { createHash } from 'node:crypto';
import { MAX_SERVER_SKILLS, MAX_SKILLS, type Skill, type SkillInput, type SkillTemplateState } from '@hearth/shared';
import type { Kysely, Selectable } from 'kysely';
import { v7 as uuidv7 } from 'uuid';
import type { DB, ServerSkillTable, SkillTable } from '../db/schema.ts';
import { HttpError } from '../http/errors.ts';
import { LEGACY_TEMPLATES, SKILL_TEMPLATES, type SkillLang, templateText } from '../skills/builtin.ts';

/** `userSetting` key of accounts that got the first built-in skill before templates were tracked. */
const LEGACY_SEEDED_KEY = 'skillsSeeded';
/**
 * `userSetting` key: the templates an account was given, as a JSON array of
 * keys. A skill the user deleted does not come back; a new template does.
 */
const OFFERED_KEY = 'skillTemplates';

/**
 * Fingerprint of a skill's text.
 *
 * @param skill - Name, description and instructions.
 * @returns 16 hex characters.
 */
export function skillHash(skill: Pick<SkillInput, 'name' | 'description' | 'instructions'>): string {
  return createHash('sha256')
    .update(JSON.stringify([skill.name, skill.description, skill.instructions]))
    .digest('hex')
    .slice(0, 16);
}

/** How a stored skill stands to its template; null without one. */
function templateState(row: Selectable<SkillTable>): SkillTemplateState | null {
  if (!row.template) {
    return null;
  }
  const template = templateText(row.template, row.templateLang);
  return {
    key: row.template,
    edited: skillHash(row) !== row.templateHash,
    newer: template !== undefined && skillHash(template) !== row.templateHash,
  };
}

function toSkill(row: Selectable<SkillTable>): Skill {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    enabled: Number(row.enabled) === 1,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
    source: 'own',
    template: templateState(row),
  };
}

function serverToSkill(row: Selectable<ServerSkillTable>, enabled: boolean): Skill {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    enabled,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
    source: 'server',
    template: null,
  };
}

async function ownRows(db: Kysely<DB>, userId: string): Promise<Selectable<SkillTable>[]> {
  return db.selectFrom('skill').selectAll().where('userId', '=', userId).orderBy('createdAt').orderBy('id').execute();
}

/** The keys of templates an account was given, from its settings. */
async function offeredTemplates(db: Kysely<DB>, userId: string): Promise<{ keys: string[]; stored: boolean }> {
  const rows = await db
    .selectFrom('userSetting')
    .select(['key', 'value'])
    .where('userId', '=', userId)
    .where('key', 'in', [OFFERED_KEY, LEGACY_SEEDED_KEY])
    .execute();
  const offered = rows.find((row) => row.key === OFFERED_KEY);
  if (offered) {
    try {
      const keys: unknown = JSON.parse(offered.value);
      return { keys: Array.isArray(keys) ? keys.filter((key): key is string => typeof key === 'string') : [], stored: true };
    } catch {
      return { keys: [], stored: true };
    }
  }
  // Before 20.12.2026 an account got only the Obsidian skill, once.
  return { keys: rows.length > 0 ? ['obsidian-flow'] : [], stored: false };
}

/**
 * Brings an account's skills in line with the built-in templates:
 * - a skill from before templates were tracked is recognised by its name;
 * - a skill the user left unchanged takes a changed template;
 * - a template the account never had arrives, in the account's language.
 *
 * Changed skills keep the user's text; the settings offer the new version.
 * Two requests at once do no harm: updates check the old fingerprint, and a
 * unique index keeps a template to one skill per account.
 */
async function syncTemplates(db: Kysely<DB>, userId: string, lang: SkillLang): Promise<void> {
  const offered = await offeredTemplates(db, userId);
  const rows = await ownRows(db, userId);
  const now = Date.now();
  const taken = (name: string, except: string) => rows.some((row) => row.id !== except && row.name.toLowerCase() === name.toLowerCase());

  for (const row of rows) {
    const legacy = row.template ? undefined : LEGACY_TEMPLATES.find((item) => item.name === row.name);
    if (legacy && !rows.some((other) => other.template === legacy.key)) {
      await db
        .updateTable('skill')
        .set({ template: legacy.key, templateLang: legacy.lang, templateHash: legacy.hash })
        .where('id', '=', row.id)
        .where('template', 'is', null)
        .execute();
      Object.assign(row, { template: legacy.key, templateLang: legacy.lang, templateHash: legacy.hash });
    }
  }

  for (const row of rows) {
    const template = row.template ? templateText(row.template, row.templateLang) : undefined;
    if (!template) {
      continue;
    }
    const current = skillHash(template);
    if (current === row.templateHash || skillHash(row) !== row.templateHash || taken(template.name, row.id)) {
      continue;
    }
    const result = await db
      .updateTable('skill')
      .set({ name: template.name, description: template.description, instructions: template.instructions, templateHash: current, updatedAt: now })
      .where('id', '=', row.id)
      .where('templateHash', '=', row.templateHash)
      .executeTakeFirst();
    if (Number(result.numUpdatedRows) > 0) {
      Object.assign(row, { name: template.name, description: template.description, instructions: template.instructions, templateHash: current });
    }
  }

  const keys = [...offered.keys];
  let count = rows.length;
  for (const [index, template] of SKILL_TEMPLATES.entries()) {
    if (keys.includes(template.key)) {
      continue;
    }
    if (count >= MAX_SKILLS) {
      // Comes once there is room again.
      break;
    }
    const text = lang === 'de' ? template.de : template.en;
    keys.push(template.key);
    if (taken(text.name, '') || rows.some((row) => row.template === template.key)) {
      continue;
    }
    await db
      .insertInto('skill')
      .values({
        id: uuidv7(),
        userId,
        name: text.name,
        description: text.description,
        instructions: text.instructions,
        enabled: text.enabled === false ? 0 : 1,
        createdAt: now + index,
        updatedAt: now + index,
        template: template.key,
        templateLang: lang,
        templateHash: skillHash(text),
      })
      .onConflict((conflict) => conflict.columns(['userId', 'template']).doNothing())
      .execute();
    count += 1;
  }
  if (!offered.stored || keys.length !== offered.keys.length) {
    await db
      .insertInto('userSetting')
      .values({ userId, key: OFFERED_KEY, value: JSON.stringify(keys), updatedAt: now })
      .onConflict((conflict) => conflict.columns(['userId', 'key']).doUpdateSet({ value: JSON.stringify(keys), updatedAt: now }))
      .execute();
  }
}

/** The admin's skills an account sees: those switched on for all, with the user's own switch. */
async function serverSkillsFor(db: Kysely<DB>, userId: string): Promise<Skill[]> {
  const rows = await db.selectFrom('serverSkill').selectAll().where('enabled', '=', 1).orderBy('createdAt').orderBy('id').execute();
  if (rows.length === 0) {
    return [];
  }
  const off = new Set((await db.selectFrom('serverSkillOff').select('skillId').where('userId', '=', userId).execute()).map((row) => row.skillId));
  return rows.map((row) => serverToSkill(row, !off.has(row.id)));
}

/**
 * The user's skills, oldest first, then the admin's for every account. The
 * built-in templates arrive and update here, see {@link syncTemplates}.
 *
 * @param db - Open database.
 * @param userId - Whose.
 * @param lang - Language for templates the account gets now.
 * @returns The skills.
 */
export async function listSkills(db: Kysely<DB>, userId: string, lang: SkillLang): Promise<Skill[]> {
  await syncTemplates(db, userId, lang);
  return [...(await ownRows(db, userId)).map(toSkill), ...(await serverSkillsFor(db, userId))];
}

/** Rejects a name another own skill of the user has, case ignored. */
function assertFreeName(rows: Selectable<SkillTable>[], name: string, except?: string): void {
  if (rows.some((row) => row.id !== except && row.name.toLowerCase() === name.toLowerCase())) {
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
  const existing = await ownRows(db, userId);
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
    template: null,
    templateLang: null,
    templateHash: null,
  };
  await db.insertInto('skill').values(row).execute();
  return toSkill(row);
}

/**
 * Replaces a skill of the user. A skill made from a template keeps the
 * link: changed, it stops following the template.
 *
 * @param db - Open database.
 * @param userId - Whose.
 * @param id - Skill id.
 * @param input - Checked with `skillInputSchema`.
 * @returns The skill, or null if the user has none with this id.
 * @throws {HttpError} 409 `skill_name_taken`.
 */
export async function updateSkill(db: Kysely<DB>, userId: string, id: string, input: SkillInput): Promise<Skill | null> {
  const existing = await ownRows(db, userId);
  if (!existing.some((row) => row.id === id)) {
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
 * Settles a skill made from a template: `adopt` makes it the template's
 * current text again, `keep` keeps the user's text and stops offering this
 * version.
 *
 * @param db - Open database.
 * @param userId - Whose.
 * @param id - Skill id.
 * @param action - What the user chose.
 * @returns The skill, or null if the user has none with this id.
 * @throws {HttpError} 409 `skill_template_gone` without a template, `skill_name_taken` when another skill has its name.
 */
export async function settleTemplate(db: Kysely<DB>, userId: string, id: string, action: 'adopt' | 'keep'): Promise<Skill | null> {
  const existing = await ownRows(db, userId);
  const row = existing.find((item) => item.id === id);
  if (!row) {
    return null;
  }
  const template = row.template ? templateText(row.template, row.templateLang) : undefined;
  if (!template) {
    throw new HttpError(409, 'skill_template_gone', 'The skill has no template');
  }
  const current = skillHash(template);
  if (action === 'adopt') {
    assertFreeName(existing, template.name, id);
    await db
      .updateTable('skill')
      .set({ name: template.name, description: template.description, instructions: template.instructions, templateHash: current, updatedAt: Date.now() })
      .where('id', '=', id)
      .execute();
  } else {
    await db.updateTable('skill').set({ templateHash: current }).where('id', '=', id).execute();
  }
  return toSkill(await db.selectFrom('skill').selectAll().where('id', '=', id).executeTakeFirstOrThrow());
}

/**
 * Removes a skill of the user. One made from a template does not come back.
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

/**
 * Switches a skill of the admin on or off for one user.
 *
 * @param db - Open database.
 * @param userId - Whose switch.
 * @param id - The admin's skill.
 * @param enabled - On or off.
 * @returns The skill as the user sees it, or null if the admin has no such skill switched on.
 */
export async function setServerSkillEnabled(db: Kysely<DB>, userId: string, id: string, enabled: boolean): Promise<Skill | null> {
  const row = await db.selectFrom('serverSkill').selectAll().where('id', '=', id).where('enabled', '=', 1).executeTakeFirst();
  if (!row) {
    return null;
  }
  if (enabled) {
    await db.deleteFrom('serverSkillOff').where('userId', '=', userId).where('skillId', '=', id).execute();
  } else {
    await db
      .insertInto('serverSkillOff')
      .values({ userId, skillId: id })
      .onConflict((conflict) => conflict.columns(['userId', 'skillId']).doNothing())
      .execute();
  }
  return serverToSkill(row, enabled);
}

/**
 * The admin's skills for every account, oldest first.
 *
 * @param db - Open database.
 * @returns All of them, also those switched off.
 */
export async function listServerSkills(db: Kysely<DB>): Promise<Skill[]> {
  const rows = await db.selectFrom('serverSkill').selectAll().orderBy('createdAt').orderBy('id').execute();
  return rows.map((row) => serverToSkill(row, Number(row.enabled) === 1));
}

/** Rejects a name another skill of the admin has, case ignored. */
async function assertFreeServerName(db: Kysely<DB>, name: string, except?: string): Promise<number> {
  const rows = await db.selectFrom('serverSkill').select(['id', 'name']).execute();
  if (rows.some((row) => row.id !== except && row.name.toLowerCase() === name.toLowerCase())) {
    throw new HttpError(409, 'skill_name_taken', 'Another skill has this name');
  }
  return rows.length;
}

/**
 * Stores a skill of the admin for every account.
 *
 * @param db - Open database.
 * @param input - Checked with `skillInputSchema`.
 * @returns The skill.
 * @throws {HttpError} 409 `skill_name_taken`, or `skill_limit` at {@link MAX_SERVER_SKILLS}.
 */
export async function addServerSkill(db: Kysely<DB>, input: SkillInput): Promise<Skill> {
  if ((await assertFreeServerName(db, input.name)) >= MAX_SERVER_SKILLS) {
    throw new HttpError(409, 'skill_limit', `At most ${MAX_SERVER_SKILLS} skills`);
  }
  const now = Date.now();
  const row: Selectable<ServerSkillTable> = {
    id: uuidv7(),
    name: input.name,
    description: input.description,
    instructions: input.instructions,
    enabled: input.enabled === false ? 0 : 1,
    createdAt: now,
    updatedAt: now,
  };
  await db.insertInto('serverSkill').values(row).execute();
  return serverToSkill(row, row.enabled === 1);
}

/**
 * Replaces a skill of the admin; every account reads the new text from its
 * next message on.
 *
 * @param db - Open database.
 * @param id - Skill id.
 * @param input - Checked with `skillInputSchema`.
 * @returns The skill, or null if there is none with this id.
 * @throws {HttpError} 409 `skill_name_taken`.
 */
export async function updateServerSkill(db: Kysely<DB>, id: string, input: SkillInput): Promise<Skill | null> {
  await assertFreeServerName(db, input.name, id);
  const result = await db
    .updateTable('serverSkill')
    .set({ name: input.name, description: input.description, instructions: input.instructions, enabled: input.enabled === false ? 0 : 1, updatedAt: Date.now() })
    .where('id', '=', id)
    .executeTakeFirst();
  if (Number(result.numUpdatedRows) === 0) {
    return null;
  }
  const row = await db.selectFrom('serverSkill').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  return serverToSkill(row, Number(row.enabled) === 1);
}

/**
 * Removes a skill of the admin from every account.
 *
 * @param db - Open database.
 * @param id - Skill id.
 * @returns False if there is none with this id.
 */
export async function removeServerSkill(db: Kysely<DB>, id: string): Promise<boolean> {
  const result = await db.deleteFrom('serverSkill').where('id', '=', id).executeTakeFirst();
  return Number(result.numDeletedRows) > 0;
}

/** What chats and agents get of the skills the user switched on. */
export interface SkillsContext {
  /** The skills switched on: own first, then the admin's whose names no own skill has. */
  skills: Skill[];
  /** Fingerprint; a chat sends the skills again only when it changes. Empty without skills. */
  hash: string;
  /** Names and descriptions for models that load the instructions with a tool. */
  list: string;
  /** Everything, for agents without such a tool. */
  full: string;
}

/** Fences one skill's instructions for an agent; a line of the skill cannot close it early. */
export function fenced(text: string): string {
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
  const own = new Set(skills.filter((skill) => skill.source === 'own').map((skill) => skill.name.toLowerCase()));
  // An own skill of the same name stands in for the admin's.
  const on = skills.filter((skill) => skill.enabled && (skill.source === 'own' || !own.has(skill.name.toLowerCase())));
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
 * @param form - `list` for models with the tool, `full` for agents without.
 * @returns The note, or null.
 */
export function skillsNote(lastHash: string | undefined, context: SkillsContext, form: 'list' | 'full'): string | null {
  if ((lastHash ?? '') === context.hash) {
    return null;
  }
  return context[form] || '[Hearth skills: the user switched all skills off; earlier skill notes no longer apply.]';
}
