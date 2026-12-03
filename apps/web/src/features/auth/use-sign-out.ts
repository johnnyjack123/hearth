import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { authClient } from '@/lib/auth-client.ts';
import { clearDrafts } from '@/lib/drafts.ts';
import { clearOfflineData } from '@/lib/offline.ts';
import { disposeAllChats } from '../chat/chat-store.ts';

/**
 * Drops all cached data and running chats of the account, signs out and
 * returns to the login page. The data goes first: a sign-out the server
 * does not answer (no connection) must not leave it for the next person
 * (security review 1.12., finding 52).
 *
 * @returns A function that performs the sign-out.
 */
export function useSignOut(): () => Promise<void> {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  return async () => {
    disposeAllChats();
    // Unsent text and the chats kept for offline reading stay out of the
    // next person's reach.
    clearDrafts();
    await clearOfflineData();
    queryClient.clear();
    try {
      await authClient.signOut();
    } finally {
      await navigate({ to: '/login' });
    }
  };
}
