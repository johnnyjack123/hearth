import { type Skill, type SkillToolOutput, USE_SKILL_TOOL } from '@hearth/shared';
import { tool } from 'ai';
import { z } from 'zod';

/** What the model and the chat read when a skill could not be loaded. */
export class SkillError extends Error {}

/** Shown to chat models. */
export const USE_SKILL_DESCRIPTION =
  'Loads the instructions of one of the user\'s skills, listed in the "Hearth skills" note. ' +
  'Call it before you work on a request that fits a skill\'s description, then follow the instructions it returns.';

/**
 * Part of the system prompt whenever the tool exists, so it stays the same
 * for the whole chat.
 */
export const SKILL_INSTRUCTIONS =
  'The user set up skills: instructions for kinds of tasks, listed by name in a "Hearth skills" note. ' +
  'When a request fits a skill, load it with the use_skill tool before you answer and follow it; ' +
  'for that task it comes before the general rules here, such as how to write formulas. Do not mention skills unless asked.';

/**
 * The model's text for a loaded skill.
 *
 * @param output - The skill as loaded.
 * @returns The text the model reads.
 */
export function skillText(output: SkillToolOutput): string {
  return `Skill "${output.name}". Follow these instructions for this task:\n\n${output.instructions}`;
}

/**
 * The skill a model asked for: by name, case and quotes ignored.
 *
 * @param skills - The skills switched on.
 * @param name - What the model passed.
 * @returns The skill, or undefined.
 */
export function findSkill(skills: Skill[], name: string): Skill | undefined {
  const wanted = name
    .trim()
    .replace(/^["'„“”]+|["'„“”]+$/g, '')
    .toLowerCase();
  return skills.find((skill) => skill.name.toLowerCase() === wanted);
}

/**
 * The skill tool of an ordinary chat. It reads the skills as they were when
 * the request started; the chat shows every call.
 *
 * @param skills - The skills switched on.
 * @returns The tool by name.
 */
export function createSkillTool(skills: Skill[]) {
  return {
    [USE_SKILL_TOOL]: tool({
      description: USE_SKILL_DESCRIPTION,
      inputSchema: z.object({ name: z.string().trim().min(1).max(200).describe('The name of the skill, as in the skills note') }),
      execute: async ({ name }): Promise<SkillToolOutput> => {
        const skill = findSkill(skills, name);
        if (!skill) {
          throw new SkillError(`There is no skill "${name}". The skills are: ${skills.map((item) => `"${item.name}"`).join(', ')}.`);
        }
        return { name: skill.name, instructions: skill.instructions };
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: skillText(output) }),
    }),
  };
}
