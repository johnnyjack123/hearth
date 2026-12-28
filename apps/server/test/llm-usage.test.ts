import { describe, expect, it } from 'vitest';
import {
  boundDollars,
  callBound,
  callDollars,
  type CallTokens,
  countsTokensOnly,
  FALLBACK_OUTPUT_TOKENS,
  googleModel,
  meterUsage,
  OutputMeter,
  type UsageProtocol,
} from '../src/llm-usage.ts';

/** Runs `parts` through the meter, as the provider sends them, and returns what it reported. */
async function metered(protocol: UsageProtocol, stream: boolean, parts: string[]): Promise<{ tokens: CallTokens | null; text: string }> {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) {
        controller.enqueue(encoder.encode(part));
      }
      controller.close();
    },
  });
  let tokens: CallTokens | null = null;
  const text = await new Response(
    meterUsage(body, stream, protocol, (found) => {
      tokens = found;
    }),
  ).text();
  return { tokens, text };
}

const sse = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;

describe('tokens of Anthropic and Google calls in the pass-through (security review 1.12., finding 29)', () => {
  it('reads an Anthropic stream: input and cache from message_start, output from the last message_delta', async () => {
    const parts = [
      sse({ type: 'message_start', message: { usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 1 } } }),
      sse({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hallo' } }),
      sse({ type: 'message_delta', usage: { output_tokens: 20 } }),
      // Split across chunks like a real stream.
      'data: {"type":"message_delta","usa',
      'ge":{"output_tokens":42}}\n\n',
    ];
    const { tokens, text } = await metered('anthropic', true, parts);
    expect(tokens).toEqual({ input: 10, cacheRead: 100, cacheWrite: 5, output: 42 });
    // The bytes pass unchanged.
    expect(text).toBe(parts.join(''));
  });

  it('reads an Anthropic answer as JSON', async () => {
    const { tokens } = await metered('anthropic', false, [JSON.stringify({ content: [], usage: { input_tokens: 7, output_tokens: 3 } })]);
    expect(tokens).toEqual({ input: 7, cacheRead: 0, cacheWrite: 0, output: 3 });
  });

  it('reads Google streams and arrays: the prompt without its cached part, thinking counts as output', async () => {
    const usage = { promptTokenCount: 120, cachedContentTokenCount: 100, candidatesTokenCount: 30, thoughtsTokenCount: 12 };
    const viaSse = await metered('google', true, [
      sse({ candidates: [], usageMetadata: { promptTokenCount: 120, cachedContentTokenCount: 100, candidatesTokenCount: 4 } }),
      sse({ candidates: [], usageMetadata: usage }),
    ]);
    expect(viaSse.tokens).toEqual({ input: 20, cacheRead: 100, cacheWrite: 0, output: 42 });
    // Without `alt=sse` the stream is one JSON array.
    const viaArray = await metered('google', false, [`[${JSON.stringify({ candidates: [] })},\n`, `${JSON.stringify({ usageMetadata: usage })}]`]);
    expect(viaArray.tokens).toEqual({ input: 20, cacheRead: 100, cacheWrite: 0, output: 42 });
  });

  it('reports nothing for answers without usage or cut off', async () => {
    expect((await metered('anthropic', false, ['{"input_tokens": 12}'])).tokens).toBeNull();
    expect((await metered('google', false, ['[{"usageMetadata": {"promptTokenCount"'])).tokens).toBeNull();
  });

  it('prices cache reads and writes at their own prices, else at the input price', () => {
    const tokens = { input: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000, output: 1_000_000 };
    expect(callDollars({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, tokens)).toBeCloseTo(22.05, 10);
    expect(callDollars({ input: 1, output: 4 }, tokens)).toBeCloseTo(7, 10);
    expect(callDollars({ output: 4 }, tokens)).toBeNull();
  });

  it('knows the model of a Google path and the free token counting', () => {
    expect(googleModel('v1beta/models/gemini-3.5-flash:streamGenerateContent')).toBe('gemini-3.5-flash');
    expect(googleModel('v1beta/models/gemini-3.5-flash:countTokens')).toBeNull();
    expect(countsTokensOnly('v1/messages/count_tokens')).toBe(true);
    expect(countsTokensOnly('v1beta/models/gemini-3.5-flash:countTokens')).toBe(true);
    expect(countsTokensOnly('v1/messages')).toBe(false);
  });
});

describe('what the model wrote in an answer without usage (security review 28.12., finding 6)', () => {
  const written = (stream: boolean, parts: string[]) => {
    const meter = new OutputMeter(stream);
    const encoder = new TextEncoder();
    for (const part of parts) {
      meter.push(encoder.encode(part));
    }
    return meter.tokens();
  };

  it('counts text, thinking and tool arguments of streams, at three characters a token', () => {
    const chat = [
      sse({ id: 'chatcmpl-1', model: 'some-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'abc' } }] }),
      // Split in the middle of an event, as networks do.
      sse({ choices: [{ delta: { reasoning: 'def', reasoning_details: [{ type: 'reasoning.text', text: 'def' }] } }] }).slice(0, 20),
      sse({ choices: [{ delta: { reasoning: 'def', reasoning_details: [{ type: 'reasoning.text', text: 'def' }] } }] }).slice(20),
      sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'read', arguments: '{"path":"a"}' } }] } }] }),
      'data: [DONE]\n\n',
    ];
    // abc, def and the twelve characters of the arguments.
    expect(written(true, chat)).toBe(6);
    const anthropic = [
      'event: content_block_delta\n',
      sse({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmmmmm' } }),
      sse({ type: 'content_block_delta', delta: { type: 'signature_delta', signature: 'x'.repeat(300) } }),
      sse({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"a":1}' } }),
    ];
    expect(written(true, anthropic)).toBe(5);
    // The Responses API repeats its deltas when a part is done.
    const responses = [sse({ type: 'response.output_text.delta', delta: 'abcdef' }), sse({ type: 'response.output_text.done', text: 'abcdef' })];
    expect(written(true, responses)).toBe(2);
  });

  it('counts an answer cut off in the middle with all its characters', () => {
    // `abc`, then the 43 characters after `data:` of the event the stream stopped in.
    expect(written(true, [sse({ choices: [{ delta: { content: 'abc' } }] }), 'data: {"choices":[{"delta":{"content":"abcdefghi'])).toBe(Math.ceil((3 + 43) / 3));
    expect(written(false, [JSON.stringify({ choices: [{ message: { content: 'x'.repeat(30) } }], usage: null })])).toBe(10);
    expect(written(false, ['{"candidates":[{"content":{"parts":[{"text":"abc'])).toBe(48 / 3);
    expect(written(true, [])).toBe(0);
  });
});

describe('the most a call through the pass-through can cost (re-check of the security review 28.12., finding 1)', () => {
  const plain = { contextWindow: 10_000, maxOutput: 4_000, reasoning: false, input: 2, output: 8 };
  const bound = (path: string, request: Record<string, unknown>, pricing: Parameters<typeof callBound>[4] = plain, protocol: Parameters<typeof callBound>[0] = 'openai') =>
    callBound(protocol, path, request, JSON.stringify(request), pricing);

  it('counts the input from the request, in bytes, at most the context window', () => {
    const request = { model: 'm', messages: [{ role: 'user', content: 'x'.repeat(3_000) }] };
    expect(bound('chat/completions', request).input).toBe(Math.ceil(JSON.stringify(request).length / 3));
    // A character of Chinese is about a token.
    const chinese = { model: 'm', messages: [{ role: 'user', content: '\u{4F60}'.repeat(3_000) }] };
    expect(bound('chat/completions', chinese).input).toBeGreaterThanOrEqual(3_000);
    expect(bound('chat/completions', { messages: 'x'.repeat(90_000) }).input).toBe(10_000);
    // What the provider kept from earlier calls counts as a full window.
    expect(bound('responses', { model: 'm', input: 'Hallo', previous_response_id: 'resp_1' }).input).toBe(10_000);
    expect(bound('responses', { model: 'm', input: 'Hallo', previous_response_id: 'resp_1' }, null).input).toBe(200_000);
  });

  it('trusts the longest answer a call asks for only for models that do not think', () => {
    expect(bound('chat/completions', { max_tokens: 500 }).output).toBe(500);
    expect(bound('chat/completions', { max_tokens: 500, max_completion_tokens: 900 }).output).toBe(900);
    expect(bound('responses', { max_output_tokens: 300 }).output).toBe(300);
    expect(bound('messages', { max_tokens: 700 }, plain, 'anthropic').output).toBe(700);
    expect(bound('models/m:generateContent', { generationConfig: { maxOutputTokens: 600 } }, plain, 'google').output).toBe(600);
    // Never more than the model writes.
    expect(bound('chat/completions', { max_tokens: 50_000 }).output).toBe(4_000);
    // Asked for in a way not every provider reads, or not at all: the longest the model writes.
    expect(bound('chat/completions', {}).output).toBe(4_000);
    expect(bound('chat/completions', { max_completion_tokens: 500 }).output).toBe(4_000);
    expect(bound('chat/completions', { MAX_TOKENS: 500 }).output).toBe(4_000);
    expect(bound('chat/completions', { max_tokens: '500' }).output).toBe(4_000);
    // A model that thinks may think past what was asked for.
    expect(bound('chat/completions', { max_tokens: 500 }, { ...plain, reasoning: true }).output).toBe(4_000);
    expect(bound('chat/completions', { max_tokens: 500 }, { input: 2, output: 8 }).output).toBe(FALLBACK_OUTPUT_TOKENS);
    expect(bound('chat/completions', { max_tokens: 50_000 }, null).output).toBe(50_000);
    expect(bound('embeddings', { input: 'Hallo' }).output).toBe(0);
  });

  it('counts every answer a call asks for', () => {
    expect(bound('chat/completions', { max_tokens: 500, n: 3 }).output).toBe(1_500);
    expect(bound('completions', { max_tokens: 500, Best_Of: 4 }).output).toBe(2_000);
    expect(bound('models/m:generateContent', { generationConfig: { maxOutputTokens: 600, candidateCount: 2 } }, plain, 'google').output).toBe(1_200);
  });

  it('prices the bound, and what passed by if that was more', () => {
    const call = { input: 1_000, output: 500 };
    expect(boundDollars(plain, call)).toBeCloseTo((1_000 * 2 + 500 * 8) / 1_000_000, 12);
    expect(boundDollars(plain, call, 2_000)).toBeCloseTo((1_000 * 2 + 2_000 * 8) / 1_000_000, 12);
    expect(boundDollars(null, call)).toBe(0);
  });
});
