import type { ChatMessage } from '../services/conversations.ts';
import { fenced } from '../services/skills.ts';

/**
 * The skill the user chose for a user message, as the model reads it in
 * front of the message. It comes from the stored message, so later
 * requests read the same text even after the user changed the skill.
 *
 * @param message - A stored message.
 * @returns The note, or null.
 */
export function messageSkill(message: ChatMessage): string | null {
  const skill = message.role === 'user' ? message.metadata?.skill : undefined;
  if (!skill) {
    return null;
  }
  return `[Hearth: For this message the user chose the skill "${skill.name}". Follow its instructions:]\n${fenced(skill.instructions)}`;
}
