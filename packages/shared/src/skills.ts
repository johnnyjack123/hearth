import { z } from 'zod';

/** Tool of ordinary chats that loads the instructions of one of the user's skills. */
export const USE_SKILL_TOOL = 'use_skill';

/** Skills a user keeps at most; the list of names and descriptions goes into every chat. */
export const MAX_SKILLS = 30;

/** Skills the admin sets up for every account at most. */
export const MAX_SERVER_SKILLS = 30;

/** Longest name of a skill in characters. */
export const MAX_SKILL_NAME_CHARS = 60;

/** Longest description (when a skill applies) in characters. */
export const MAX_SKILL_DESCRIPTION_CHARS = 300;

/** Longest instructions of a skill in characters. */
export const MAX_SKILL_INSTRUCTIONS_CHARS = 20_000;

/**
 * Instructions the user wrote for a kind of task, such as notes for
 * Obsidian. A chat model sees the names and descriptions and loads the
 * instructions when a request fits ({@link USE_SKILL_TOOL}); an agent gets
 * them whole. Only the user writes skills, models never.
 */
export interface Skill {
  /** Skill id (UUID). */
  id: string;
  /** Short name, unique per user regardless of case. */
  name: string;
  /** When the skill applies, in the user's words. */
  description: string;
  /** What the model does then. */
  instructions: string;
  /** Switched off, the skill stays but no chat sees it. */
  enabled: boolean;
  /** Creation time, epoch milliseconds. */
  createdAt: number;
  /** Time of the last change, epoch milliseconds. */
  updatedAt: number;
  /**
   * `own`: the user's, including those made from a template. `server`: the
   * admin's for every account; the user only switches it on or off.
   */
  source: 'own' | 'server';
  /** For an own skill made from a built-in template: how it stands to it. */
  template: SkillTemplateState | null;
}

/**
 * How a skill made from a built-in template stands to it. Unchanged skills
 * follow the template by themselves; changed ones keep the user's text.
 */
export interface SkillTemplateState {
  /** The template's key, such as `obsidian-flow`. */
  key: string;
  /** The user changed the skill since it was last made from the template. */
  edited: boolean;
  /** The template changed since; the user may take the new version. */
  newer: boolean;
}

/**
 * What to do about the template of a skill: `adopt` makes the skill the
 * template's current text again (the user's changes go), `keep` keeps the
 * user's text and stops telling of this version.
 */
export const skillTemplateActionSchema = z.object({ action: z.enum(['adopt', 'keep']) }).strict();

/** Validates switching a skill of the admin on or off for oneself. */
export const serverSkillToggleSchema = z.object({ enabled: z.boolean() }).strict();

/** Text on one line without control or format characters (direction marks). */
const lineSchema = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u);

/** Validates a skill the user adds or changes. */
export const skillInputSchema = z
  .object({
    name: lineSchema(MAX_SKILL_NAME_CHARS),
    description: lineSchema(MAX_SKILL_DESCRIPTION_CHARS),
    instructions: z.string().trim().min(1).max(MAX_SKILL_INSTRUCTIONS_CHARS),
    enabled: z.boolean().default(true),
  })
  .strict();

/** See {@link skillInputSchema}. */
export type SkillInput = z.input<typeof skillInputSchema>;

/** Validates `GET /api/skills?lang=`: the language of the skills a new account starts with. */
export const skillsQuerySchema = z.object({ lang: z.enum(['de', 'en']).default('en') });

/** A skill the user chose for one message, as stored with it. */
export interface ChosenSkill {
  /** The skill's name. */
  name: string;
  /** Its instructions when the message was sent. */
  instructions: string;
}

/**
 * Output of {@link USE_SKILL_TOOL}: the skill as it was when the model
 * loaded it. Stored with the call, so later requests of the chat read the
 * same text even after the user changed the skill.
 */
export interface SkillToolOutput {
  /** The skill's name. */
  name: string;
  /** Its instructions. */
  instructions: string;
}
