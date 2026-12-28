import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ConversationDetail, ConversationSummary, CostStatus, ProviderCredential } from '@hearth/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addCost, CostGuard, costGuard, MAX_PARALLEL_REPLIES, setOwnLimit, spentOn } from '../src/services/costs.ts';
import type { ChatMessage } from '../src/services/conversations.ts';
import { FALLBACK_OUTPUT_TOKENS } from '../src/llm-usage.ts';
import { createScriptedLlm, createTestServer, DIALECTS, eventually, readChunks, type Step, type TestServer } from './helpers.ts';

// The test catalog prices mock-1 at 2 and 8 dollars per million tokens; each
// mock call reads 5 and writes 7 tokens: 0.000066 $.
const CALL = (5 * 2 + 7 * 8) / 1_000_000;

describe.each(DIALECTS)('daily cost limit on %s', (kind) => {
  let server: TestServer;
  let cookie: string;
  let credential: ProviderCredential;
  let script: Step[] = [];

  beforeEach(async () => {
    server = await createTestServer(kind, { llm: createScriptedLlm(() => script) });
    cookie = await server.signUp('owner@example.com');
    credential = (await (
      await server.request('POST', '/api/providers', { cookie, body: { kind: 'openai', label: 'Work', apiKey: 'sk-test-0123456789abcdef' } })
    ).json()) as ProviderCredential;
  });

  afterEach(async () => {
    await server.close();
  });

  const costs = async () => (await (await server.request('GET', '/api/costs', { cookie })).json()) as CostStatus;
  /** Lets the limit held after a raise belong to yesterday, as if the day had passed. */
  const nextDay = async () => {
    const held = await server.database.db.selectFrom('userSetting').select('value').where('key', '=', 'costLimitHeld').executeTakeFirstOrThrow();
    const value = { ...(JSON.parse(held.value) as object), day: '2000-01-01' };
    await server.database.db.updateTable('userSetting').set({ value: JSON.stringify(value) }).where('key', '=', 'costLimitHeld').execute();
  };
  const newChat = async () => ((await (await server.request('POST', '/api/conversations', { cookie, body: {} })).json()) as ConversationSummary).id;
  const messages = async (id: string) =>
    ((await (await server.request('GET', `/api/conversations/${id}`, { cookie })).json()) as ConversationDetail<ChatMessage>).messages;
  const chat = (id: string, text: string) =>
    server.request('POST', `/api/conversations/${id}/chat`, {
      cookie,
      body: { message: { id: `m-${Math.random().toString(36).slice(2)}`, role: 'user', parts: [{ type: 'text', text }] }, credentialId: credential.id, modelId: 'mock-1' },
    });

  it('counts what replies cost and refuses new messages at the limit', async () => {
    expect(await costs()).toMatchObject({ spent: 0, limit: null, own: null, server: null });
    script = [{ text: 'Hallo.' }];
    const id = await newChat();
    await (await chat(id, 'Hallo')).text();
    await eventually(async () => (await messages(id)).length === 2);
    // The reply and the title of the new chat.
    await eventually(async () => Math.abs((await costs()).spent - 2 * CALL) < 1e-9);

    const limited = (await (await server.request('PUT', '/api/costs/limit', { cookie, body: { daily: 0.0001 } })).json()) as CostStatus;
    expect(limited).toMatchObject({ limit: 0.0001, own: 0.0001 });
    const refused = await chat(id, 'Noch was?');
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe('cost_limit');
    // Nothing stored for the refused message.
    expect(await messages(id)).toHaveLength(2);

    // Removing the limit counts from the next day (security review 1.12.,
    // finding 30): until then the old one holds.
    const removed = (await (await server.request('PUT', '/api/costs/limit', { cookie, body: { daily: null } })).json()) as CostStatus;
    expect(removed).toMatchObject({ limit: 0.0001, own: null, ownToday: 0.0001 });
    expect((await chat(id, 'Jetzt?')).status).toBe(429);
    await nextDay();
    expect(await costs()).toMatchObject({ limit: null, own: null });
    expect((await costs()).ownToday).toBeUndefined();
    expect((await chat(id, 'Jetzt?')).status).toBe(200);
  });

  it('lowers the own limit at once and raises it only from the next day (security review 1.12., finding 30)', async () => {
    await server.request('PUT', '/api/costs/limit', { cookie, body: { daily: 0.2 } });
    // Raised: 1 $ from tomorrow, 0.2 $ still today.
    const raised = (await (await server.request('PUT', '/api/costs/limit', { cookie, body: { daily: 1 } })).json()) as CostStatus;
    expect(raised).toMatchObject({ limit: 0.2, own: 1, ownToday: 0.2 });
    // Raising again the same day does not lift today's limit either.
    expect(await (await server.request('PUT', '/api/costs/limit', { cookie, body: { daily: 5 } })).json()).toMatchObject({ limit: 0.2, own: 5, ownToday: 0.2 });
    // Lowering applies at once, also below today's.
    const lowered = (await (await server.request('PUT', '/api/costs/limit', { cookie, body: { daily: 0.1 } })).json()) as CostStatus;
    expect(lowered).toMatchObject({ limit: 0.1, own: 0.1 });
    expect(lowered.ownToday).toBeUndefined();
    // A raise between today's and the old one still waits for tomorrow.
    expect(await (await server.request('PUT', '/api/costs/limit', { cookie, body: { daily: 0.15 } })).json()).toMatchObject({ limit: 0.1, own: 0.15, ownToday: 0.1 });
    await nextDay();
    expect(await costs()).toMatchObject({ limit: 0.15, own: 0.15 });
    // The admin's limit for everyone still applies at once, either way.
    expect((await server.request('PATCH', '/api/admin/settings', { cookie, body: { dailyCostLimit: 0.12 } })).status).toBe(200);
    expect(await costs()).toMatchObject({ limit: 0.12, own: 0.15, server: 0.12 });
  });

  it('takes the lower of the admin limit for everyone and the own one', async () => {
    expect((await server.request('PATCH', '/api/admin/settings', { cookie, body: { dailyCostLimit: 0.5 } })).status).toBe(200);
    expect(await costs()).toMatchObject({ limit: 0.5, server: 0.5, own: null });
    await server.request('PUT', '/api/costs/limit', { cookie, body: { daily: 0.2 } });
    expect(await costs()).toMatchObject({ limit: 0.2, server: 0.5, own: 0.2 });
    expect((await server.request('PUT', '/api/costs/limit', { cookie, body: { daily: -1 } })).status).toBe(400);
  });

  it('stops a running reply after the model call that reached the limit', async () => {
    await server.request('PUT', '/api/costs/limit', { cookie, body: { daily: CALL / 2 } });
    // A tool call, then the answer: the second call never comes.
    script = [{ tool: 'calculate', input: { expressions: ['1 + 1'] } }, { text: 'Zwei.' }];
    const id = await newChat();
    const chunks = await readChunks(await chat(id, 'Was ist 1 + 1?'));
    const notice = chunks.find((chunk) => chunk.type === 'data-notice') as { data?: { code?: string } } | undefined;
    expect(notice?.data?.code).toBe('cost_limit');
    expect(chunks.some((chunk) => chunk.type === 'text-delta' && String((chunk as { delta?: unknown }).delta).includes('Zwei'))).toBe(false);
  });

  it('counts running replies and refuses the model calls of devices at the limit', async () => {
    const pairing = (await (await server.request('POST', '/api/pairing', { body: { name: 'PC' }, headers: { origin: '' } })).json()) as {
      userCode: string;
      deviceCode: string;
    };
    await server.request('POST', `/api/devices/pairing/${pairing.userCode}`, { cookie, body: { approve: true } });
    const { token } = (await (
      await server.request('POST', '/api/pairing/token', { body: { deviceCode: pairing.deviceCode }, headers: { origin: '' } })
    ).json()) as { token: string };
    const device = { origin: '', authorization: `Bearer ${token}` };
    const call = () => server.request('POST', `/api/llm/proxy/${credential.id}/chat/completions`, { headers: device, body: { model: 'mock-1', messages: [] } });

    await server.request('PUT', '/api/costs/limit', { cookie, body: { daily: 0.01 } });
    // An agent's reply that has cost 0.02 $ so far counts before it is stored.
    const userId = (await server.database.db.selectFrom('user').select('id').executeTakeFirstOrThrow()).id;
    costGuard(server.database.db).report('c1', userId, 0.02);
    expect((await costs()).spent).toBeCloseTo(0.02, 9);
    const refused = await call();
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { error: { type: string } }).error.type).toBe('cost_limit');
    // Listing models costs nothing and stays open.
    expect((await server.request('GET', `/api/llm/proxy/${credential.id}/models`, { headers: device })).status).not.toBe(429);
    costGuard(server.database.db).end('c1');
    expect((await costs()).spent).toBe(0);
  });

  it('lets parallel messages through only as far as the limit goes (security review 1.12., finding 30)', async () => {
    script = [{ text: 'Hallo.' }];
    // One reply with its title costs 2 calls; the limit allows one and a half.
    await server.request('PUT', '/api/costs/limit', { cookie, body: { daily: 3 * CALL } });
    const chats = await Promise.all(Array.from({ length: 30 }, () => newChat()));
    const responses = await Promise.all(chats.map((id) => chat(id, 'Hallo')));
    const statuses = responses.map((response) => response.status);
    await Promise.all(responses.map((response) => response.text()));
    expect(statuses.filter((status) => status === 200).length).toBeLessThanOrEqual(2);
    expect(statuses.filter((status) => status === 429).length).toBeGreaterThanOrEqual(28);
  });

  it('holds the limit for parallel messages into the same chat too (second review 3.12., finding 3)', async () => {
    script = [{ text: 'Hallo.' }];
    await server.request('PUT', '/api/costs/limit', { cookie, body: { daily: 3 * CALL } });
    const id = await newChat();
    const responses = await Promise.all(Array.from({ length: 30 }, () => chat(id, 'Hallo')));
    const statuses = responses.map((response) => response.status);
    await Promise.all(responses.map((response) => response.text()));
    // Each message stops the one before; stopped ones count an estimate,
    // so the limit ends the series.
    expect(statuses.filter((status) => status === 429).length).toBeGreaterThan(10);
    // How many get through depends on timing (on Postgres on a CI runner
    // only two did). Each but the last was stopped by the next and counts
    // at least a twelfth of the limit, the last one at least its call;
    // before the fix the stopped ones counted nothing.
    const through = statuses.filter((status) => status === 200).length;
    const least = ((through - 1) * 3 * CALL) / 12 + CALL;
    let spent = 0;
    await eventually(async () => {
      spent = (await costs()).spent;
      return spent >= least - 0.000_001 * through;
    }, 15_000).catch(() => {
      throw new Error(`spent ${spent}, wanted at least ${least}; statuses ${statuses.join(',')}`);
    });
    // And the limit holds, give or take the reply that reached it.
    expect(spent).toBeLessThan(2 * 3 * CALL);
  });

  it('counts model calls of devices through the pass-through that no reply reports (security review 1.12., finding 29)', async () => {
    const upstream = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'application/json' });
        // OpenRouter says what it billed.
        response.end(JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 7, cost: 0.004 } }));
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    try {
      const port = (upstream.address() as AddressInfo).port;
      const billed = (await (
        await server.request('POST', '/api/providers', { cookie, body: { kind: 'openai-compatible', label: 'Billed', baseUrl: `http://127.0.0.1:${port}/or` } })
      ).json()) as ProviderCredential;
      const pairing = (await (await server.request('POST', '/api/pairing', { body: { name: 'PC' }, headers: { origin: '' } })).json()) as {
        userCode: string;
        deviceCode: string;
      };
      await server.request('POST', `/api/devices/pairing/${pairing.userCode}`, { cookie, body: { approve: true } });
      const { token } = (await (
        await server.request('POST', '/api/pairing/token', { body: { deviceCode: pairing.deviceCode }, headers: { origin: '' } })
      ).json()) as { token: string };
      const device = { origin: '', authorization: `Bearer ${token}` };
      const call = async (id: string) =>
        (await server.request('POST', `/api/llm/proxy/${id}/chat/completions`, { headers: device, body: { model: 'm', messages: [] } })).text();

      await call(billed.id);
      await eventually(async () => Math.abs((await costs()).spent - 0.004) < 1e-9);
      // At the limit, the next call is refused.
      await server.request('PUT', '/api/costs/limit', { cookie, body: { daily: 0.004 } });
      expect((await server.request('POST', `/api/llm/proxy/${billed.id}/chat/completions`, { headers: device, body: { model: 'm', messages: [] } })).status).toBe(429);
    } finally {
      await new Promise((resolve) => upstream.close(resolve));
    }
  });

  it('counts what the model wrote and models the catalog does not list (security review 28.12., finding 6)', async () => {
    // A stand-in for OpenAI, whose models the test catalog prices.
    const sent: { path: string; body: Record<string, unknown> }[] = [];
    const original = globalThis.fetch;
    const written = 'x'.repeat(3_000);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith('https://api.openai.com/')) {
        return original(input, init);
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push({ path: new URL(url).pathname, body });
      if (body.stream === true) {
        // Ten chunks of text and no usage at the end.
        const chunk = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: written } }] })}\n\n`;
        return new Response(`${chunk.repeat(10)}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
      }
      // Tokens without a bill, in the shape of the Responses API or Chat Completions.
      const usage = url.endsWith('/responses') ? { input_tokens: 1000, output_tokens: 1000 } : { prompt_tokens: 1000, completion_tokens: 1000 };
      return new Response(JSON.stringify({ usage }), { headers: { 'content-type': 'application/json' } });
    });
    try {
      const pairing = (await (await server.request('POST', '/api/pairing', { body: { name: 'PC' }, headers: { origin: '' } })).json()) as {
        userCode: string;
        deviceCode: string;
      };
      await server.request('POST', `/api/devices/pairing/${pairing.userCode}`, { cookie, body: { approve: true } });
      const { token } = (await (
        await server.request('POST', '/api/pairing/token', { body: { deviceCode: pairing.deviceCode }, headers: { origin: '' } })
      ).json()) as { token: string };
      const device = { origin: '', authorization: `Bearer ${token}` };
      const call = (path: string, body: Record<string, unknown>) => server.request('POST', `/api/llm/proxy/${credential.id}/${path}`, { headers: device, body });
      const spentBy = async (step: () => Promise<unknown>) => {
        const before = (await costs()).spent;
        await step();
        let added = 0;
        await eventually(async () => {
          added = (await costs()).spent - before;
          return added > 0;
        });
        return added;
      };
      // 1000 tokens in, 1000 out at 2 and 8 $ per million.
      const tokens = (1000 * 2 + 1000 * 8) / 1_000_000;

      // A stream is asked for its usage; one that names none counts what
      // the model wrote (30 000 characters, some 10 000 tokens at 8 $), or
      // what it could write, if that is more (re-check 28.12., finding 1).
      const stream = await spentBy(async () => (await call('chat/completions', { model: 'mock-1', stream: true, messages: [{ role: 'user', content: 'Hallo' }] })).text());
      expect(sent[0]?.body.stream_options).toEqual({ include_usage: true });
      expect(stream).toBeGreaterThan((9_000 * 8) / 1_000_000);
      expect(stream).toBeGreaterThanOrEqual((FALLBACK_OUTPUT_TOKENS * 8) / 1_000_000);
      // A model id the catalog does not list counts like the model it is
      // a snapshot of.
      const snapshot = await spentBy(async () => (await call('chat/completions', { model: 'mock-1-2026-12-01', messages: [] })).text());
      expect(snapshot).toBeCloseTo(tokens, 9);
      // The Responses API names its usage in other words.
      const responses = await spentBy(async () => (await call('responses', { model: 'mock-1', input: 'Hallo' })).text());
      expect(responses).toBeCloseTo(tokens, 9);
      expect(sent.map((request) => request.path)).toEqual(['/v1/chat/completions', '/v1/chat/completions', '/v1/responses']);

      // At the limit, the next call is refused.
      const spent = (await costs()).spent;
      await server.request('PUT', '/api/costs/limit', { cookie, body: { daily: Math.floor(spent * 1_000_000) / 1_000_000 } });
      expect((await call('chat/completions', { model: 'mock-1', messages: [] })).status).toBe(429);
      expect(sent).toHaveLength(3);
    } finally {
      vi.restoreAllMocks();
    }
  });

  /** Pairs a computer with the account and returns the headers of its calls. */
  const pairDevice = async () => {
    const pairing = (await (await server.request('POST', '/api/pairing', { body: { name: 'PC' }, headers: { origin: '' } })).json()) as {
      userCode: string;
      deviceCode: string;
    };
    await server.request('POST', `/api/devices/pairing/${pairing.userCode}`, { cookie, body: { approve: true } });
    const { token } = (await (
      await server.request('POST', '/api/pairing/token', { body: { deviceCode: pairing.deviceCode }, headers: { origin: '' } })
    ).json()) as { token: string };
    return { origin: '', authorization: `Bearer ${token}` };
  };
  /** Stands in for a provider at `prefix`; `answer` says what it does with a call. Returns the calls' bodies. */
  const standIn = (prefix: string, answer: (url: string, body: Record<string, unknown>, init: RequestInit | undefined) => Promise<Response>) => {
    const sent: Record<string, unknown>[] = [];
    const original = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith(prefix)) {
        return original(input, init);
      }
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (init?.body) {
        sent.push(body);
      }
      return answer(url, body, init);
    });
    return sent;
  };
  const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
  /** An answer that sends `first` and then nothing until the caller hangs up. */
  const stalled = (first: unknown) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(first)}\n\n`));
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );

  it('refuses calls the provider answers later (re-check of the security review 28.12., finding 1)', async () => {
    const sent = standIn('https://api.openai.com/', async () => json({ usage: { input_tokens: 1, output_tokens: 1 } }));
    try {
      const device = await pairDevice();
      const call = (body: Record<string, unknown>) => server.request('POST', `/api/llm/proxy/${credential.id}/responses`, { headers: device, body });
      const refused = await call({ model: 'mock-1', input: 'Hallo', background: true });
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { error: { type: string } }).error.type).toBe('background_not_allowed');
      expect((await call({ model: 'mock-1', input: 'Hallo', Background: 'yes' })).status).toBe(400);
      expect(sent).toHaveLength(0);
      const answered = await call({ model: 'mock-1', input: 'Hallo', background: false });
      expect(answered.status).toBe(200);
      await answered.text();
      expect(sent).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('counts calls cut off before their usage at what they can cost (re-check of the security review 28.12., finding 1)', async () => {
    const sent = standIn('https://api.openai.com/', async (_url, body, init) => {
      if (body.stream === true) {
        return stalled({ choices: [{ index: 0, delta: { content: 'Hallo' } }] });
      }
      // Answers only at its end, like a call without a stream.
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(signal.reason);
        }
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    try {
      const device = await pairDevice();
      const added = async (step: () => Promise<void>) => {
        const before = (await costs()).spent;
        await step();
        let added = 0;
        await eventually(async () => {
          added = (await costs()).spent - before;
          return added > 0;
        });
        return added;
      };
      const cutOff = (body: Record<string, unknown>) =>
        added(async () => {
          const response = await server.request('POST', `/api/llm/proxy/${credential.id}/chat/completions`, {
            headers: device,
            body: { ...body, stream: true, messages: [{ role: 'user', content: 'Hallo' }] },
          });
          const reader = response.body?.getReader();
          await reader?.read();
          await reader?.cancel();
        });
      // A model that does not think counts the longest answer the call asked for ...
      const asked = await cutOff({ model: 'mock-plain', max_tokens: 500 });
      expect(asked).toBeGreaterThanOrEqual((500 * 8) / 1_000_000);
      expect(asked).toBeLessThan((1_000 * 2 + 600 * 8) / 1_000_000);
      // ... else the longest answer the model writes.
      expect(await cutOff({ model: 'mock-plain' })).toBeGreaterThanOrEqual((4_000 * 8) / 1_000_000);
      expect(await cutOff({ model: 'mock-1', max_tokens: 500 })).toBeGreaterThanOrEqual((FALLBACK_OUTPUT_TOKENS * 8) / 1_000_000);

      // A call hung up on before its answer began counts the same: the provider has it.
      const aborted = await added(async () => {
        const controller = new AbortController();
        const body = JSON.stringify({ model: 'mock-plain', max_tokens: 500, messages: [] });
        // With its length, so the body limit hands this very request on, with its signal.
        const pending = server.app.request(
          new Request(`http://localhost/api/llm/proxy/${credential.id}/chat/completions`, {
            method: 'POST',
            headers: { authorization: device.authorization, 'content-type': 'application/json', 'content-length': String(body.length) },
            body,
            signal: controller.signal,
          }),
        );
        await eventually(async () => sent.length === 4);
        controller.abort();
        await Promise.resolve(pending).catch(() => undefined);
      });
      expect(aborted).toBeGreaterThanOrEqual((500 * 8) / 1_000_000);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('replaces the count of a cut-off OpenRouter call with what OpenRouter billed (re-check of the security review 28.12., finding 1)', async () => {
    const openRouter = (await (
      await server.request('POST', '/api/providers', { cookie, body: { kind: 'openrouter', label: 'OR', apiKey: 'sk-or-test-0123456789abcdef' } })
    ).json()) as ProviderCredential;
    const lookups: string[] = [];
    standIn('https://openrouter.ai/', async (url, _body, init) => {
      if (url.includes('/generation?')) {
        lookups.push(`${url} ${new Headers(init?.headers).get('authorization')}`);
        return json({ data: { id: 'gen-cut-1', total_cost: 0.0123 } });
      }
      return stalled({ id: 'gen-cut-1', choices: [{ index: 0, delta: { content: 'Hallo' } }] });
    });
    try {
      const device = await pairDevice();
      const before = (await costs()).spent;
      const response = await server.request('POST', `/api/llm/proxy/${openRouter.id}/chat/completions`, {
        headers: device,
        body: { model: 'deepseek/deepseek-v4-flash', stream: true, max_tokens: 500, messages: [{ role: 'user', content: 'Hallo' }] },
      });
      const reader = response.body?.getReader();
      await reader?.read();
      await reader?.cancel();
      await eventually(async () => Math.abs((await costs()).spent - before - 0.0123) < 1e-9, 10_000);
      expect(lookups).toEqual(['https://openrouter.ai/api/v1/generation?id=gen-cut-1 Bearer sk-or-test-0123456789abcdef']);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('lets parallel calls through the pass-through only as far as the limit goes (re-check of the security review 28.12., finding 1)', async () => {
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const sent = standIn('https://api.openai.com/', async () => {
      await gate;
      // About what the call can cost: 20 tokens in, 500 out.
      return json({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 500 } });
    });
    try {
      const device = await pairDevice();
      // A call can cost some 0.004 $; the limit allows two and a half.
      await server.request('PUT', '/api/costs/limit', { cookie, body: { daily: 0.01 } });
      const calls = Array.from({ length: 8 }, async () => {
        const response = await server.request('POST', `/api/llm/proxy/${credential.id}/chat/completions`, {
          headers: device,
          body: { model: 'mock-plain', max_tokens: 500, messages: [] },
        });
        await response.text();
        return response.status;
      });
      // Two fit, a third gets the rest; the others wait for them to end.
      await eventually(async () => sent.length === 3);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(sent).toHaveLength(3);
      open();
      const statuses = await Promise.all(calls);
      expect(statuses.filter((status) => status === 200)).toHaveLength(3);
      expect(statuses.filter((status) => status === 429)).toHaveLength(5);
      expect(sent).toHaveLength(3);
      // Past the limit by one call at most.
      const spent = (await costs()).spent;
      expect(spent).toBeGreaterThan(0.01);
      expect(spent).toBeLessThan(0.01 + (1_000 * 2 + 500 * 8) / 1_000_000);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('cost guard', () => {
  it('holds a share of the limit for each running reply and allows six at most', async () => {
    const server = await createTestServer('sqlite');
    try {
      await server.signUp('owner@example.com');
      const userId = (await server.database.db.selectFrom('user').select('id').executeTakeFirstOrThrow()).id;
      let now = Date.now();
      const guard = new CostGuard(server.database.db, () => now);
      // Without a limit only the number counts.
      for (let index = 0; index < MAX_PARALLEL_REPLIES; index += 1) {
        await guard.begin(`c${index}`, userId);
      }
      await expect(guard.begin('c9', userId)).rejects.toThrow(/at the same time/);
      for (let index = 0; index < MAX_PARALLEL_REPLIES; index += 1) {
        guard.end(`c${index}`);
      }

      await setOwnLimit(server.database.db, userId, 1);
      // Nothing known about the cost of a reply: each holds half.
      await guard.begin('a', userId);
      await guard.begin('b', userId);
      await expect(guard.begin('c', userId)).rejects.toThrow(/limit/);
      // A reply reports its cost as it goes; the user reaches the limit with all of them.
      expect(guard.report('a', userId, 0.3)).toBe(false);
      expect(guard.report('b', userId, 0.7)).toBe(true);
      // Stored, as `saveMessage` does.
      await addCost(server.database.db, userId, 0.3);
      guard.end('a');
      guard.end('b', false);

      // A call through the pass-through counts until a reply reports it ...
      guard.direct(userId, 'd1', 5, 7, 0.05);
      expect((await guard.status(userId)).spent).toBeCloseTo(0.35, 9);
      guard.claim('d1', 5, 7);
      expect((await guard.status(userId)).spent).toBeCloseTo(0.3, 9);
      // ... or, after a while, on its own.
      guard.direct(userId, 'd1', 1, 2, 0.05);
      now += 3 * 60_000;
      expect((await guard.status(userId)).spent).toBeCloseTo(0.35, 9);
      expect(await spentOn(server.database.db, userId, new Date(now))).toBeCloseTo(0.35, 9);
    } finally {
      await server.close();
    }
  });

  it('counts a reply that ends while the spending is read, with all it stored', async () => {
    const server = await createTestServer('sqlite');
    try {
      await server.signUp('owner@example.com');
      const userId = (await server.database.db.selectFrom('user').select('id').executeTakeFirstOrThrow()).id;
      /** Holds one reading of the database until the test lets it go. */
      class HeldGuard extends CostGuard {
        hold: Promise<void> | null = null;

        protected override async spentToday(user: string, now: Date): Promise<number> {
          const spent = await super.spentToday(user, now);
          const hold = this.hold;
          this.hold = null;
          if (hold) {
            await hold;
          }
          return spent;
        }
      }
      const guard = new HeldGuard(server.database.db);
      await setOwnLimit(server.database.db, userId, 1);
      await guard.begin('a', userId);
      // While running, a reply reports its model calls; the title of a new
      // chat joins its cost only when it is stored.
      guard.report('a', userId, 0.3);
      let release: (value: void) => void = () => {};
      guard.hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      // The reading looks at the database before the reply is stored ...
      const reading = guard.status(userId);
      await eventually(async () => guard.hold === null);
      // ... which then stores it with its title and ends it, as `streamChat` does.
      await addCost(server.database.db, userId, 0.5);
      guard.end('a');
      release();
      expect((await reading).spent).toBeCloseTo(0.5, 9);
      expect((await guard.status(userId)).spent).toBeCloseTo(0.5, 9);

      // A stopped reply's estimate is written in the background and counts
      // until it is there.
      const stopped = new CostGuard(server.database.db);
      await stopped.begin('c', userId);
      const before = (await stopped.status(userId)).spent;
      stopped.end('c', true, true);
      const after = (await stopped.status(userId)).spent;
      expect(after).toBeGreaterThan(before);
    } finally {
      await server.close();
    }
  });

  it('holds what model calls through the pass-through can cost, past the rest by one call at most (re-check of the security review 28.12., finding 1)', async () => {
    const server = await createTestServer('sqlite');
    try {
      await server.signUp('owner@example.com');
      const userId = (await server.database.db.selectFrom('user').select('id').executeTakeFirstOrThrow()).id;
      const guard = new CostGuard(server.database.db);
      // Without a limit nothing waits.
      (await guard.holdCall(userId, 5)).release();
      await setOwnLimit(server.database.db, userId, 1);
      const first = await guard.holdCall(userId, 0.4);
      const second = await guard.holdCall(userId, 0.4);
      // The third does not fit and gets the rest ...
      const third = await guard.holdCall(userId, 0.4);
      // ... so the fourth waits for one of them to end.
      let started = false;
      const waiting = guard.holdCall(userId, 0.1).then((held) => {
        started = true;
        return held;
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(started).toBe(false);
      // The first spent half of what it held.
      guard.direct(userId, 'd', 1, 1, 0.2);
      first.release();
      const fourth = await waiting;
      // Another call that does not fit waits while one that got the rest
      // runs, until the device hangs up.
      const controller = new AbortController();
      const fifth = guard.holdCall(userId, 0.4, controller.signal);
      controller.abort();
      await expect(fifth).rejects.toThrow(/running now/);
      // At the limit, a call is refused at once.
      guard.direct(userId, 'd', 2, 2, 0.8);
      await expect(guard.holdCall(userId, 0.01)).rejects.toThrow(/reached/);
      for (const held of [second, third, fourth]) {
        held.release();
      }
    } finally {
      await server.close();
    }
  });

  it('counts an estimate until the provider\'s bill replaces it (re-check of the security review 28.12., finding 1)', async () => {
    const server = await createTestServer('sqlite');
    try {
      await server.signUp('owner@example.com');
      const userId = (await server.database.db.selectFrom('user').select('id').executeTakeFirstOrThrow()).id;
      let now = Date.now();
      const guard = new CostGuard(server.database.db, () => now);
      const estimate = guard.estimate(userId, 'd', 100, 4_000, 0.5, true);
      expect((await guard.status(userId)).spent).toBeCloseTo(0.5, 9);
      // Still waiting for the bill after the time a reply has to claim a call.
      now += 3 * 60_000;
      expect((await guard.status(userId)).spent).toBeCloseTo(0.5, 9);
      expect(await spentOn(server.database.db, userId, new Date(now))).toBeCloseTo(0, 9);
      estimate.replace(0.01);
      expect((await guard.status(userId)).spent).toBeCloseTo(0.01, 9);
      expect(await spentOn(server.database.db, userId, new Date(now))).toBeCloseTo(0.01, 9);
      // Without a bill, the estimate is stored as it is.
      guard.estimate(userId, 'd', 100, 4_000, 0.5, true);
      now += 6 * 60_000;
      expect((await guard.status(userId)).spent).toBeCloseTo(0.51, 9);
      expect(await spentOn(server.database.db, userId, new Date(now))).toBeCloseTo(0.51, 9);
    } finally {
      await server.close();
    }
  });
});
