import type { ChatMessage } from './services/conversations.ts';

/**
 * The passage a user message replies to, as the model reads it in front of
 * the message. Marked as a quote, so the model takes it neither for the
 * user's own words nor for instructions: it comes from an earlier reply,
 * which may itself carry text from a web page.
 *
 * @param quote - The quoted passage, see `MessageMetadata.quote`.
 * @returns The note, the same for the same passage (the prompt cache).
 */
export function quoteNote(quote: string): string {
  const lines = quote
    .trim()
    .split('\n')
    .map((line) => (line.trim() ? `> ${line.trimEnd()}` : '>'));
  return `[Hearth: The user is replying to this passage from earlier in the chat:]\n${lines.join('\n')}`;
}

/**
 * The quote of a user message as a note, if it has one.
 *
 * @param message - A stored message.
 * @returns The note, or null.
 */
export function messageQuote(message: ChatMessage): string | null {
  const quote = message.role === 'user' ? message.metadata?.quote?.trim() : undefined;
  return quote ? quoteNote(quote) : null;
}
