import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ConversationSummary, CostStatus, HostCheckStatus, OpenRouterHostAccess, ProviderCredential } from '@hearth/shared';
import { describe, expect, it } from 'vitest';
import { OpenRouterRouting } from '../src/openrouter.ts';
import { accessFromAnswer, HostProber, probeCost, probeHost, type ProbeResult } from '../src/openrouter-access.ts';
import { blockedHosts } from '../src/services/host-access.ts';
import { createTestServer } from './helpers.ts';

const MODEL = 'deepseek/deepseek-v4.1-flash';
/** What the stand-in bills for a probe of an allowed host. */
const PROBE_COST = 0.000_5;
const KEY = { id: 'cred-1', apiKey: 'sk-or-test', baseUrl: 'https://openrouter.test/api/v1' };

/** A routing that lists two hosts for every model, without going online. */
function twoHosts() {
  return new OpenRouterRouting(
    async () => ({
      data: {
        endpoints: [
          { tag: 'deepinfra/fp8', provider_name: 'DeepInfra', pricing: { prompt: '0.0000001', completion: '0.0000002' } },
          { tag: 'deepseek', provider_name: 'DeepSeek', pricing: { prompt: '0.00000015', completion: '0.0000006' } },
        ],
      },
    }),
    Date.now,
    async () => null,
  );
}

describe('host probes', () => {
  it('read what an answer says about the host', () => {
    expect(accessFromAnswer(200, {})).toBe('allowed');
    expect(accessFromAnswer(404, { error: { message: 'No allowed providers are available for the selected model.', code: 404 } })).toBe('blocked');
    // The host itself refused: the request got there.
    expect(accessFromAnswer(400, { error: { message: 'max_tokens too small', metadata: { provider_name: 'DeepInfra' } } })).toBe('allowed');
    expect(accessFromAnswer(429, { error: { message: 'Rate limited' } })).toBe('unknown');
    expect(accessFromAnswer(500, null)).toBe('unknown');
  });

  it('read what OpenRouter billed for a probe', () => {
    expect(probeCost({ choices: [], usage: { prompt_tokens: 8, completion_tokens: 1, cost: 0.000_012 } })).toBe(0.000_012);
    expect(probeCost({ error: { message: 'No allowed providers', code: 404 } })).toBe(0);
    expect(probeCost({ usage: { cost: 'a lot' } })).toBe(0);
    expect(probeCost({ usage: { cost: -1 } })).toBe(0);
    expect(probeCost(null)).toBe(0);
  });

  it('ask each host once, a few at a time, and share a check that runs', async () => {
    let running = 0;
    let most = 0;
    const asked: string[] = [];
    const prober = new HostProber(async ({ host }) => {
      asked.push(host);
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return host.startsWith('ok') ? { state: 'allowed', cost: 0.001 } : { state: 'blocked', cost: 0 };
    });
    const hosts = Array.from({ length: 10 }, (_, index) => (index < 3 ? `ok-${index}` : `no-${index}`));
    const [started, joined] = await Promise.all([prober.check(KEY, MODEL, hosts), prober.check(KEY, MODEL, hosts)]);
    expect(started.states.get('ok-0')).toBe('allowed');
    expect(started.states.get('no-5')).toBe('blocked');
    expect(joined.states).toBe(started.states);
    expect(asked).toHaveLength(10);
    expect(most).toBeLessThanOrEqual(6);
    // The cost of the probes goes to the caller that started them, once.
    expect(started.cost).toBeCloseTo(0.003, 9);
    expect(joined.cost).toBe(0);
  });

  it('send a one-token request only the host may serve', async () => {
    const bodies: Record<string, unknown>[] = [];
    const standIn = http.createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        const parsed = JSON.parse(body) as { provider: { only: string[] } };
        bodies.push({ ...parsed, authorization: request.headers.authorization, path: request.url });
        const host = parsed.provider.only[0];
        response.writeHead(host === 'open' ? 200 : host === 'ignored' ? 404 : 503, { 'content-type': 'application/json' });
        response.end(JSON.stringify(host === 'open' ? { choices: [], usage: { cost: 0.000_02 } } : { error: { message: 'x', code: 404 } }));
      });
    });
    await new Promise<void>((resolve) => standIn.listen(0, '127.0.0.1', resolve));
    try {
      const baseUrl = `http://127.0.0.1:${(standIn.address() as AddressInfo).port}/api/v1`;
      const results: ProbeResult[] = [];
      for (const host of ['open', 'ignored', 'busy']) {
        results.push(await probeHost({ apiKey: 'sk-or-test', baseUrl, model: MODEL, host }));
      }
      expect(results).toEqual([
        { state: 'allowed', cost: 0.000_02 },
        { state: 'blocked', cost: 0 },
        { state: 'unknown', cost: 0 },
      ]);
      expect(bodies[0]).toMatchObject({
        path: '/api/v1/chat/completions',
        authorization: 'Bearer sk-or-test',
        model: MODEL,
        max_tokens: 1,
        provider: { only: ['open'], allow_fallbacks: false },
      });
    } finally {
      await new Promise((resolve) => standIn.close(resolve));
    }
  });

  it('keep the hosts an account rules out out of the cheapest order', async () => {
    const routing = twoHosts();
    expect(await routing.order(MODEL, { noFourBit: false })).toEqual(['deepinfra/fp8', 'deepseek']);
    expect(await routing.order(MODEL, { noFourBit: false, exclude: new Set(['deepinfra']) })).toEqual(['deepseek']);
  });
});

describe('host checks of an account', () => {
  async function setUp() {
    const asked: string[] = [];
    const server = await createTestServer('sqlite', {
      openRouter: twoHosts(),
      hostProber: new HostProber(async ({ host, model }) => {
        asked.push(`${model} ${host}`);
        // A host the account allows answers, and the token costs a little.
        return host === 'deepinfra' ? { state: 'allowed', cost: PROBE_COST } : { state: 'blocked', cost: 0 };
      }),
    });
    const cookie = await server.signUp('owner@example.com');
    const add = async (kind: string, as = cookie) =>
      (await (await server.request('POST', '/api/providers', { cookie: as, body: { kind, label: kind, apiKey: 'sk-or-0123456789abcdef' } })).json()) as ProviderCredential;
    const openRouter = await add('openrouter');
    // A chat on a model makes it one of the latest.
    const chatOn = async (modelId: string) => {
      const { id } = (await (await server.request('POST', '/api/conversations', { cookie, body: {} })).json()) as ConversationSummary;
      await server.database.db.updateTable('conversation').set({ credentialId: openRouter.id, modelId, updatedAt: Date.now() }).where('id', '=', id).execute();
    };
    const access = async (model: string, as = cookie) =>
      server.request('GET', `/api/openrouter/access?model=${encodeURIComponent(model)}&credential=${openRouter.id}`, { cookie: as });
    return { server, cookie, openRouter, add, chatOn, access, asked };
  }

  it('checks a model of the latest chats once and keeps the result for a week', async () => {
    const { server, cookie, openRouter, chatOn, access, asked } = await setUp();
    try {
      // Not used in a chat yet: nothing is checked, nothing hidden.
      expect(await (await access(MODEL)).json()).toMatchObject({ checked: false, blocked: [] });
      expect(asked).toEqual([]);

      await chatOn(MODEL);
      const first = (await (await access(MODEL)).json()) as OpenRouterHostAccess;
      expect(first).toMatchObject({ checked: true, blocked: ['deepseek'], allowed: ['deepinfra'] });
      expect(asked).toHaveLength(2);
      // Asked again: from the database, no new probes.
      await access(MODEL);
      expect(asked).toHaveLength(2);
      const user = await server.database.db.selectFrom('user').select('id').executeTakeFirstOrThrow();
      expect(await blockedHosts(server.database.db, user.id, openRouter.id, MODEL)).toEqual(new Set(['deepseek']));

      // A week later it is checked again.
      await server.database.db.updateTable('openRouterAccess').set({ checkedAt: Date.now() - 8 * 24 * 60 * 60_000 }).execute();
      await access(MODEL);
      expect(asked).toHaveLength(4);

      // The settings card lists it; the button checks again right away.
      const status = (await (await server.request('GET', '/api/openrouter/access/status', { cookie })).json()) as HostCheckStatus;
      expect(status).toMatchObject({ enabled: true, models: [{ model: MODEL, blocked: 1, allowed: 1 }] });
      const refreshed = await server.request('POST', '/api/openrouter/access/refresh', { cookie });
      expect(refreshed.status).toBe(200);
      expect(asked).toHaveLength(6);
    } finally {
      await server.close();
    }
  });

  it('books what the probes cost and probes nothing at the daily limit (security review 1.12., finding 30)', async () => {
    const { server, cookie, chatOn, access, asked } = await setUp();
    try {
      const costs = async () => (await (await server.request('GET', '/api/costs', { cookie })).json()) as CostStatus;
      await chatOn(MODEL);
      await access(MODEL);
      expect(asked).toHaveLength(2);
      // One of the two hosts answered and billed its token.
      expect((await costs()).spent).toBeCloseTo(PROBE_COST, 9);

      // At the limit: the button says why, and nothing is asked.
      await server.request('PUT', '/api/costs/limit', { cookie, body: { daily: PROBE_COST } });
      const refused = await server.request('POST', '/api/openrouter/access/refresh', { cookie });
      expect(refused.status).toBe(429);
      expect(((await refused.json()) as { error: { code: string } }).error.code).toBe('cost_limit');
      // Nor when the result is due again: the old one stays.
      await server.database.db.updateTable('openRouterAccess').set({ checkedAt: Date.now() - 8 * 24 * 60 * 60_000 }).execute();
      expect(await (await access(MODEL)).json()).toMatchObject({ checked: true, blocked: ['deepseek'] });
      expect(asked).toHaveLength(2);
      expect((await costs()).spent).toBeCloseTo(PROBE_COST, 9);
    } finally {
      await server.close();
    }
  });

  it('checks only the five latest models', async () => {
    const { server, chatOn, access, asked } = await setUp();
    try {
      await chatOn('vendor/oldest');
      for (let index = 0; index < 5; index += 1) {
        await chatOn(`vendor/model-${index}`);
      }
      expect(await (await access('vendor/oldest')).json()).toMatchObject({ checked: false });
      expect(asked).toEqual([]);
      await access('vendor/model-0');
      expect(asked).toHaveLength(2);
    } finally {
      await server.close();
    }
  });

  it('can be switched off, which also forgets the results', async () => {
    const { server, cookie, openRouter, chatOn, access, asked } = await setUp();
    try {
      await chatOn(MODEL);
      await access(MODEL);
      const off = (await (await server.request('PUT', '/api/openrouter/access/settings', { cookie, body: { enabled: false } })).json()) as HostCheckStatus;
      expect(off.enabled).toBe(false);
      expect(await (await access(MODEL)).json()).toMatchObject({ checked: false, disabled: true, blocked: [] });
      expect((await server.request('POST', '/api/openrouter/access/refresh', { cookie })).status).toBe(409);
      expect(asked).toHaveLength(2);
      const user = await server.database.db.selectFrom('user').select('id').executeTakeFirstOrThrow();
      expect(await blockedHosts(server.database.db, user.id, openRouter.id, MODEL)).toEqual(new Set());
      // Switched on again, the next look checks anew.
      await server.request('PUT', '/api/openrouter/access/settings', { cookie, body: { enabled: true } });
      expect(await (await access(MODEL)).json()).toMatchObject({ checked: true });
      expect(asked).toHaveLength(4);
    } finally {
      await server.close();
    }
  });

  it('answers only for the owner’s OpenRouter credentials', async () => {
    const { server, add, access } = await setUp();
    try {
      const openai = await add('openai');
      const wrongKind = await server.request('GET', `/api/openrouter/access?model=${encodeURIComponent(MODEL)}&credential=${openai.id}`, {
        cookie: await server.signUp('second@example.com'),
      });
      expect(wrongKind.status).toBe(404);
      const other = await server.signUp('other@example.com');
      expect((await access(MODEL, other)).status).toBe(404);
    } finally {
      await server.close();
    }
  });
});
