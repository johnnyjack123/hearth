import type { AgentDataParts } from '@hearth/shared';
import type { Kysely } from 'kysely';
import type { DB } from '../db/schema.ts';
import { loadMessages, saveMessage } from './conversations.ts';

/** A chat whose shown workspace state changed. */
export interface RefreshedChat {
  userId: string;
  conversationId: string;
}

/**
 * Puts a project's new workspace state into the chats linked to it on that
 * device. The chat shows the latest `data-workspace` part (see
 * `latestWorkspace` in the web app), so that part changes in place: the
 * button and the popover catch up without a reply, e.g. after the user
 * merged the agent's work in a terminal. Chats without a report stay as
 * they are, and nothing else of the message changes.
 *
 * @param db - Open database.
 * @param deviceId - The device that reported; only its chats change.
 * @param project - Its project.
 * @param state - What the user's folder lacks now.
 * @returns The chats that changed, to tell their pages.
 */
export async function refreshWorkspace(
  db: Kysely<DB>,
  deviceId: string,
  project: string,
  state: AgentDataParts['workspace'],
): Promise<RefreshedChat[]> {
  const chats = await db
    .selectFrom('chatLink')
    .innerJoin('conversation', 'conversation.id', 'chatLink.conversationId')
    .select(['conversation.id as id', 'conversation.userId as userId'])
    .where('chatLink.deviceId', '=', deviceId)
    .where('chatLink.project', '=', project)
    .execute();
  const refreshed: RefreshedChat[] = [];
  for (const chat of chats) {
    const messages = await loadMessages(db, chat.id);
    const message = messages.findLast((candidate) => candidate.parts.some((part) => part.type === 'data-workspace'));
    if (!message) {
      continue;
    }
    const index = message.parts.findLastIndex((part) => part.type === 'data-workspace');
    const part = message.parts[index];
    if (part?.type !== 'data-workspace' || (part.data.commits === state.commits && part.data.changes === state.changes)) {
      continue;
    }
    const parts = message.parts.with(index, { ...part, data: { commits: state.commits, changes: state.changes } });
    await saveMessage(db, chat.id, { ...message, parts });
    refreshed.push({ userId: chat.userId, conversationId: chat.id });
  }
  return refreshed;
}
