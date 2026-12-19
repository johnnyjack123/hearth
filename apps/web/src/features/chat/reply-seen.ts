import type { ConversationSummary } from '@hearth/shared';
import { api } from '@/lib/api.ts';
import { queryKeys } from '@/lib/queries.ts';
import { queryClient } from '@/lib/query-client.ts';

/** The reply this page last reported as seen, by chat. */
const reported = new Map<string, string>();

/**
 * Tells the server that the user saw a chat's reply, so the chat list of
 * every page drops its mark. Once per reply; the own list drops it at once,
 * and loads again when the server has it (its event skips this page).
 *
 * @param conversationId - The chat on screen.
 * @param replyId - Its newest reply, by the id the stream gave it.
 */
export function markReplySeen(conversationId: string, replyId: string): void {
  if (reported.get(conversationId) === replyId) {
    return;
  }
  reported.set(conversationId, replyId);
  queryClient.setQueryData<ConversationSummary[]>(queryKeys.conversations, (list) =>
    list?.map((conversation) => (conversation.id === conversationId ? { ...conversation, unseen: false } : conversation)),
  );
  api.conversations.seen(conversationId, replyId).then(
    () => void queryClient.invalidateQueries({ queryKey: queryKeys.conversations, exact: true }),
    () => {
      // Offline or gone: the next look tries again.
      reported.delete(conversationId);
    },
  );
}
