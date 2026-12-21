import type { ModelPricing } from './pricing.ts';

/**
 * Reads what an Anthropic or Google answer says about the size of the call
 * as it passes through the LLM pass-through, so the daily cost limit counts
 * these calls by their tokens (security review 1.12., finding 29). Before,
 * only OpenAI-like answers were read; the others counted an estimate from
 * the prompt, without the answer.
 */

/** Tokens of one model call by kind; each kind has its own price. */
export interface CallTokens {
  /** Input from outside the provider's cache. */
  input: number;
  /** Input read from the provider's cache. */
  cacheRead: number;
  /** Input written to the provider's cache. */
  cacheWrite: number;
  /** Output, thinking included. */
  output: number;
}

/** The protocols whose answers this module reads. */
export type UsageProtocol = 'anthropic' | 'google';

/** Answers larger than this are passed on without being read. */
const MAX_JSON_CHARS = 8 << 20;
/** A line of a stream longer than this is skipped. */
const MAX_LINE_CHARS = 1 << 20;

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * The tokens an answer object reports, or null when it reports none.
 * Anthropic sends them in `message_start` and again, counted up, in each
 * `message_delta`; Google repeats `usageMetadata` in every chunk. Either
 * way the largest numbers seen are the call's.
 */
function reported(protocol: UsageProtocol, answer: unknown): CallTokens | null {
  if (typeof answer !== 'object' || answer === null) {
    return null;
  }
  if (protocol === 'anthropic') {
    const raw = answer as { usage?: unknown; message?: { usage?: unknown } };
    const usage = (raw.usage ?? raw.message?.usage) as
      | { input_tokens?: unknown; output_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown }
      | undefined;
    if (typeof usage !== 'object' || usage === null) {
      return null;
    }
    return {
      input: count(usage.input_tokens),
      cacheRead: count(usage.cache_read_input_tokens),
      cacheWrite: count(usage.cache_creation_input_tokens),
      output: count(usage.output_tokens),
    };
  }
  const usage = (answer as { usageMetadata?: unknown }).usageMetadata as
    | {
        promptTokenCount?: unknown;
        cachedContentTokenCount?: unknown;
        toolUsePromptTokenCount?: unknown;
        candidatesTokenCount?: unknown;
        thoughtsTokenCount?: unknown;
      }
    | undefined;
  if (typeof usage !== 'object' || usage === null) {
    return null;
  }
  // The prompt count includes what came from the cache.
  const cached = count(usage.cachedContentTokenCount);
  return {
    input: Math.max(0, count(usage.promptTokenCount) - cached) + count(usage.toolUsePromptTokenCount),
    cacheRead: cached,
    cacheWrite: 0,
    output: count(usage.candidatesTokenCount) + count(usage.thoughtsTokenCount),
  };
}

function larger(a: CallTokens | null, b: CallTokens): CallTokens {
  return a
    ? {
        input: Math.max(a.input, b.input),
        cacheRead: Math.max(a.cacheRead, b.cacheRead),
        cacheWrite: Math.max(a.cacheWrite, b.cacheWrite),
        output: Math.max(a.output, b.output),
      }
    : b;
}

/**
 * `body` as it is, calling `onTokens` once at its end with the tokens the
 * answer reported. Streams (`text/event-stream`) are read line by line;
 * other answers whole, a JSON array (Google's stream without `alt=sse`)
 * element by element. An answer that reports nothing, or is not read to
 * its end, calls nothing.
 *
 * @param body - The answer.
 * @param stream - Whether it is a server-sent event stream.
 * @param protocol - Anthropic or Google.
 * @param onTokens - Gets the call's tokens.
 * @returns The same bytes.
 */
export function meterUsage(
  body: ReadableStream<Uint8Array>,
  stream: boolean,
  protocol: UsageProtocol,
  onTokens: (tokens: CallTokens) => void,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let pending = '';
  let skipping = false;
  let tokens: CallTokens | null = null;
  const read = (answer: unknown) => {
    const found = reported(protocol, answer);
    if (found) {
      tokens = larger(tokens, found);
    }
  };
  const readLine = (line: string) => {
    // Cheap test first: most chunks carry text, not usage.
    if (!line.startsWith('data:') || !(line.includes('"usage"') || line.includes('"usageMetadata"'))) {
      return;
    }
    try {
      read(JSON.parse(line.slice(5)));
    } catch {
      // Not JSON: nothing to read.
    }
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        if (!stream) {
          if (pending.length <= MAX_JSON_CHARS) {
            pending += decoder.decode(chunk, { stream: true });
          }
          return;
        }
        // Only the new text is searched for line breaks (see `meterBill`).
        const text = decoder.decode(chunk, { stream: true });
        let start = 0;
        for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n', start)) {
          if (!skipping) {
            readLine((pending + text.slice(start, end)).trimEnd());
          }
          pending = '';
          skipping = false;
          start = end + 1;
        }
        if (!skipping) {
          pending += text.slice(start);
          if (pending.length > MAX_LINE_CHARS) {
            pending = '';
            skipping = true;
          }
        }
      },
      flush() {
        if (stream) {
          if (!skipping) {
            readLine((pending + decoder.decode()).trimEnd());
          }
        } else if (pending.length <= MAX_JSON_CHARS) {
          try {
            const answer: unknown = JSON.parse(pending + decoder.decode());
            for (const item of Array.isArray(answer) ? answer : [answer]) {
              read(item);
            }
          } catch {
            // Not JSON, or cut off: nothing to read.
          }
        }
        if (tokens) {
          onTokens(tokens);
        }
      },
    }),
  );
}

/**
 * What a call cost by the catalog's prices: cache reads and writes at their
 * own prices where the catalog has them, else at the input price.
 *
 * @param pricing - The model's prices per million tokens.
 * @param tokens - The call's tokens.
 * @returns Dollars, or null without input and output prices.
 */
export function callDollars(pricing: ModelPricing, tokens: CallTokens): number | null {
  if (pricing.input === undefined || pricing.output === undefined) {
    return null;
  }
  const read = pricing.cacheRead ?? pricing.input;
  const write = pricing.cacheWrite ?? pricing.input;
  return (tokens.input * pricing.input + tokens.cacheRead * read + tokens.cacheWrite * write + tokens.output * pricing.output) / 1_000_000;
}

/**
 * The model a Google path names (`v1beta/models/<model>:generateContent`).
 *
 * @param path - Path below the provider's root.
 * @returns The model id, or null.
 */
export function googleModel(path: string): string | null {
  return /^v1beta\/models\/([\w.-]+):(?:generateContent|streamGenerateContent)$/.exec(path)?.[1] ?? null;
}

/**
 * Whether a path only counts tokens: free, so it never counts against the
 * daily limit.
 *
 * @param path - Path below the provider's root.
 * @returns True for Anthropic's and Google's token counting.
 */
export function countsTokensOnly(path: string): boolean {
  return path === 'v1/messages/count_tokens' || /:countTokens$/.test(path);
}
