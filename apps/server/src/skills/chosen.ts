import type { ChatMessage } from '../services/conversations.ts';
import { fenced } from '../services/skills.ts';

/**
 * The skill the user chose for a user message, as the model reads it in
 * front of the message. It comes from the stored message, so later
 * requests read the same text even after the user changed the skill.
 *
 * Imported messages bring none: their instructions came from a file, and
 * the model would read them as this server's (security review 28.12.,
 * finding 8). Imports since then drop them; this covers earlier ones.
 *
 * @param message - A stored message.
 * @returns The note, or null.
 */
export function messageSkill(message: ChatMessage): string | null {
  const skill = message.role === 'user' ? message.metadata?.skill : undefined;
  if (!skill || message.metadata?.imported !== undefined) {
    return null;
  }
  return `[Hearth: For this message the user chose the skill "${skill.name}". Follow its instructions:]\n${fenced(skill.instructions)}`;
}
