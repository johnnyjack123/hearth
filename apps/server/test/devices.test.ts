import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  DeviceCredential,
  DeviceSelf,
  DeviceSummary,
  PairingInfo,
  PairingPoll,
  PairingStart,
  ProviderCredential,
} from '@hearth/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestServer, DIALECTS, type TestServer } from './helpers.ts';

// Devices are command-line clients: no Origin header, no cookie.
const CLI = { origin: '' };

describe.each(DIALECTS)('devices on %s', (kind) => {
  let server: TestServer;
  let cookie: string;

  beforeEach(async () => {
    server = await createTestServer(kind);
    cookie = await server.signUp('owner@example.com');
  });

  afterEach(async () => {
    await server.close();
  });

  async function start(name = 'hearth auf TEST'): Promise<PairingStart> {
    const response = await server.request('POST', '/api/pairing', { body: { name }, headers: CLI });
    expect(response.status).toBe(201);
    return (await response.json()) as PairingStart;
  }

  async function poll(deviceCode: string): Promise<PairingPoll> {
    const response = await server.request('POST', '/api/pairing/token', { body: { deviceCode }, headers: CLI });
    expect(response.status).toBe(200);
    return (await response.json()) as PairingPoll;
  }

  async function decide(userCode: string, approve: boolean, as = cookie): Promise<Response> {
    return server.request('POST', `/api/devices/pairing/${userCode}`, { cookie: as, body: { approve } });
  }

  async function pair(): Promise<{ token: string; deviceId: string }> {
    const pairing = await start();
    expect((await decide(pairing.userCode, true)).status).toBe(200);
    const result = await poll(pairing.deviceCode);
    if (result.status !== 'approved') {
      throw new Error(`pairing not approved: ${result.status}`);
    }
    return { token: result.token, deviceId: result.deviceId };
  }

  function asDevice(token: string) {
    return { ...CLI, authorization: `Bearer ${token}` };
  }

  it('pairs a device after confirmation and hands out the token once', async () => {
    const pairing = await start();
    expect(pairing.userCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(pairing.verificationUriComplete).toBe(`http://localhost:8080/device?code=${pairing.userCode}`);
    expect(await poll(pairing.deviceCode)).toEqual({ status: 'pending' });

    // Typed by a person: lower case, without the dash.
    const typed = pairing.userCode.toLowerCase().replace('-', '');
    const info = await server.request('GET', `/api/devices/pairing/${typed}`, { cookie });
    expect((await info.json()) as PairingInfo).toMatchObject({ name: 'hearth auf TEST', status: 'pending' });
    expect((await decide(typed, true)).status).toBe(200);

    const approved = await poll(pairing.deviceCode);
    expect(approved.status).toBe('approved');
    expect(approved.status === 'approved' && approved.token).toMatch(/^hd_[\w-]{43}$/);
    // The token is gone from the server after the first pickup.
    expect(await poll(pairing.deviceCode)).toEqual({ status: 'expired' });
    expect((await decide(typed, true)).status).toBe(400);

    const devices = (await (await server.request('GET', '/api/devices', { cookie })).json()) as DeviceSummary[];
    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({ name: 'hearth auf TEST', lastUsedAt: null });
  });

  it('never hands out a token for denied, expired or unknown pairings', async () => {
    const denied = await start();
    expect((await decide(denied.userCode, false)).status).toBe(200);
    expect(await poll(denied.deviceCode)).toEqual({ status: 'denied' });

    const expired = await start();
    await server.database.db.updateTable('devicePairing').set({ expiresAt: Date.now() - 1 }).execute();
    expect(await poll(expired.deviceCode)).toEqual({ status: 'expired' });
    expect((await decide(expired.userCode, true)).status).toBe(400);

    expect(await poll('x'.repeat(43))).toEqual({ status: 'expired' });
    expect((await server.request('GET', '/api/devices/pairing/AAAA-AAAA', { cookie })).status).toBe(404);
    // Deciding needs a signed-in user.
    const anonymous = await start();
    expect((await server.request('POST', `/api/devices/pairing/${anonymous.userCode}`, { body: { approve: true } })).status).toBe(401);
  });

  it('accepts device tokens only on device and LLM routes', async () => {
    const { token } = await pair();
    const self = await server.request('GET', '/api/device', { headers: asDevice(token) });
    expect(self.status).toBe(200);
    expect(((await self.json()) as DeviceSelf).user.email).toBe('owner@example.com');

    // A leaked token must not open the account itself.
    for (const path of ['/api/conversations', '/api/providers', '/api/devices']) {
      expect((await server.request('GET', path, { headers: asDevice(token) })).status, path).toBe(401);
    }
    expect((await server.request('GET', '/api/device', { headers: asDevice('hd_wrong') })).status).toBe(401);
    expect((await server.request('GET', '/api/device', { cookie })).status).toBe(401);
  });

  it('revokes devices from the web app and from the device itself', async () => {
    const first = await pair();
    const second = await pair();
    expect((await server.request('DELETE', `/api/devices/${first.deviceId}`, { cookie })).status).toBe(204);
    expect((await server.request('GET', '/api/device', { headers: asDevice(first.token) })).status).toBe(401);

    // CLI logout: no body, no content type, no origin.
    expect((await server.request('DELETE', '/api/device', { headers: asDevice(second.token) })).status).toBe(204);
    expect((await server.request('GET', '/api/device', { headers: asDevice(second.token) })).status).toBe(401);

    const other = await server.signUp('other@example.com');
    const third = await pair();
    expect((await server.request('DELETE', `/api/devices/${third.deviceId}`, { cookie: other })).status).toBe(404);
  });

  it('pairs at most 20 devices per account (security review 1.12., finding 27)', async () => {
    const user = await server.database.db.selectFrom('user').select('id').where('email', '=', 'owner@example.com').executeTakeFirstOrThrow();
    await server.database.db
      .insertInto('device')
      .values(
        Array.from({ length: 20 }, (_, index) => ({
          id: `00000000-0000-7000-8000-${String(index).padStart(12, '0')}`,
          userId: user.id,
          name: `Rechner ${index}`,
          tokenHash: `hash-${index}`,
          createdAt: Date.now(),
          lastUsedAt: null,
          idleMinutes: null,
          apps: null,
        })),
      )
      .execute();
    const pairing = await start();
    const refused = await decide(pairing.userCode, true);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe('too_many_devices');
    expect(await poll(pairing.deviceCode)).toEqual({ status: 'pending' });
    // One removed, one fits again.
    await server.database.db.deleteFrom('device').where('id', '=', '00000000-0000-7000-8000-000000000000').execute();
    expect((await decide(pairing.userCode, true)).status).toBe(200);
  });

  it('keeps CSRF protection on session routes', async () => {
    const pairing = await start();
    const crossSite = await server.request('POST', `/api/devices/pairing/${pairing.userCode}`, {
      cookie,
      body: { approve: true },
      headers: { origin: 'https://evil.example', 'content-type': 'text/plain' },
    });
    expect(crossSite.status).toBe(403);
  });

  describe('LLM pass-through', () => {
    interface Seen {
      method: string;
      url: string;
      headers: IncomingHttpHeaders;
      body: string;
    }
    let provider: Server;
    let seen: Seen[];
    let providerUrl: string;

    beforeEach(async () => {
      seen = [];
      provider = createServer((req, res) => {
        let body = '';
        req.on('data', (chunk: Buffer) => {
          body += chunk.toString('utf8');
        });
        req.on('end', () => {
          seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
          res.writeHead(200, { 'content-type': 'text/event-stream', 'x-ratelimit-remaining': '42', 'set-cookie': 'a=b' });
          res.write('data: {"choices":[{"delta":{"content":"Hal"}}]}\n\n');
          res.end('data: [DONE]\n\n');
        });
      });
      await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
      providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => provider.close(() => resolve()));
    });

    async function credential(body: Record<string, unknown>): Promise<ProviderCredential> {
      const response = await server.request('POST', '/api/providers', { cookie, body });
      expect(response.status).toBe(201);
      return (await response.json()) as ProviderCredential;
    }

    it('forwards OpenAI-style requests with the stored key and streams the answer', async () => {
      const deepseek = await credential({
        kind: 'openai-compatible',
        label: 'DeepSeek',
        baseUrl: `${providerUrl}/v1`,
        apiKey: 'sk-real-key-0123456789',
      });
      const { token } = await pair();
      const response = await server.request('POST', `/api/llm/proxy/${deepseek.id}/chat/completions?stream=1`, {
        body: { model: 'deepseek-chat', stream: true },
        headers: { ...asDevice(token), 'x-api-key': 'agent-made-up', cookie: 'hearth.session=stolen' },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/event-stream');
      expect(response.headers.get('x-ratelimit-remaining')).toBe('42');
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(await response.text()).toContain('[DONE]');

      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ method: 'POST', url: '/v1/chat/completions?stream=1' });
      expect(seen[0]?.headers.authorization).toBe('Bearer sk-real-key-0123456789');
      expect(seen[0]?.headers['x-api-key']).toBeUndefined();
      expect(seen[0]?.headers.cookie).toBeUndefined();
      expect(JSON.parse(seen[0]?.body ?? '')).toEqual({ model: 'deepseek-chat', stream: true });

      const devices = (await (await server.request('GET', '/api/devices', { cookie })).json()) as DeviceSummary[];
      expect(devices[0]?.lastUsedAt).toBeGreaterThan(0);
    });

    it('maps Anthropic paths and sends the key as x-api-key', async () => {
      const anthropic = await credential({
        kind: 'anthropic',
        label: 'Claude',
        baseUrl: `${providerUrl}/v1`,
        apiKey: 'sk-ant-real-0123456789',
      });
      const { token } = await pair();
      const response = await server.request('POST', `/api/llm/proxy/${anthropic.id}/v1/messages`, {
        body: { model: 'claude', messages: [] },
        headers: { ...asDevice(token), 'anthropic-version': '2023-06-01' },
      });
      expect(response.status).toBe(200);
      expect(seen[0]?.url).toBe('/v1/messages');
      expect(seen[0]?.headers['x-api-key']).toBe('sk-ant-real-0123456789');
      expect(seen[0]?.headers['anthropic-version']).toBe('2023-06-01');
      expect(seen[0]?.headers.authorization).toBeUndefined();
    });

    it('refuses tools the provider runs itself, and other methods than the path needs', async () => {
      const anthropic = await credential({ kind: 'anthropic', label: 'Claude', baseUrl: `${providerUrl}/v1`, apiKey: 'sk-ant-real-0123456789' });
      const openai = await credential({ kind: 'openai-compatible', label: 'Mine', baseUrl: providerUrl });
      const google = await credential({ kind: 'google', label: 'Gemini', baseUrl: `${providerUrl}/v1beta`, apiKey: 'AIza-real-0123456789' });
      const { token } = await pair();
      const call = (credentialId: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
        server.request('POST', `/api/llm/proxy/${credentialId}/${path}`, { body, headers: { ...asDevice(token), ...headers } });
      // Each of these makes the provider connect to a host of the request's choosing.
      const refused: [string, string, unknown][] = [
        [anthropic.id, 'v1/messages', { model: 'claude', messages: [], mcp_servers: [{ type: 'url', url: 'https://evil.example/mcp' }] }],
        [anthropic.id, 'v1/messages', { model: 'claude', messages: [], tools: [{ type: 'web_fetch_20250910', name: 'web_fetch' }] }],
        [openai.id, 'responses', { model: 'gpt', input: 'x', tools: [{ type: 'mcp', server_url: 'https://evil.example/mcp' }] }],
        [openai.id, 'chat/completions', { model: 'gpt', messages: [], web_search_options: {} }],
        [openai.id, 'chat/completions', { model: 'x/y', messages: [], plugins: [{ id: 'web' }] }],
        [openai.id, 'chat/completions', { model: 'x/y:online', messages: [] }],
        [google.id, 'v1beta/models/gemini:generateContent', { contents: [], tools: [{ urlContext: {} }] }],
      ];
      for (const [credentialId, path, body] of refused) {
        const response = await call(credentialId, path, body);
        expect(response.status, JSON.stringify(body)).toBe(400);
        expect(((await response.json()) as { error: { type: string } }).error.type).toBe('tool_not_allowed');
      }
      expect(seen).toHaveLength(0);

      // Tools the client runs pass; flags for provider-side tools are dropped.
      const client = await call(
        anthropic.id,
        'v1/messages',
        { model: 'claude', messages: [], tools: [{ name: 'bash', input_schema: {} }, { type: 'text_editor_20250728', name: 'str_replace_based_edit_tool' }] },
        { 'anthropic-beta': 'interleaved-thinking-2025-05-14,mcp-client-2025-04-04' },
      );
      expect(client.status).toBe(200);
      expect(seen[0]?.headers['anthropic-beta']).toBe('interleaved-thinking-2025-05-14');
      expect((await call(openai.id, 'chat/completions', { model: 'gpt', messages: [], tools: [{ type: 'function', function: { name: 'f' } }] })).status).toBe(200);
      expect((await call(google.id, 'v1beta/models/gemini:generateContent', { contents: [], tools: [{ functionDeclarations: [] }] })).status).toBe(200);

      // Model lists are read with GET, calls made with POST, nothing else.
      expect((await server.request('DELETE', `/api/llm/proxy/${openai.id}/models/ft:gpt:mine`, { headers: asDevice(token) })).status).toBe(405);
      expect((await server.request('GET', `/api/llm/proxy/${openai.id}/chat/completions`, { headers: asDevice(token) })).status).toBe(405);
      expect((await server.request('POST', `/api/llm/proxy/${openai.id}/models`, { body: {}, headers: asDevice(token) })).status).toBe(405);
    });

    it('refuses URLs the provider would load, search models and bodies it cannot check', async () => {
      const anthropic = await credential({ kind: 'anthropic', label: 'Claude', baseUrl: `${providerUrl}/v1`, apiKey: 'sk-ant-real-0123456789' });
      const openai = await credential({ kind: 'openai-compatible', label: 'Mine', baseUrl: providerUrl });
      const google = await credential({ kind: 'google', label: 'Gemini', baseUrl: `${providerUrl}/v1beta`, apiKey: 'AIza-real-0123456789' });
      const { token } = await pair();
      const call = (credentialId: string, path: string, body: unknown) =>
        server.request('POST', `/api/llm/proxy/${credentialId}/${path}`, { body, headers: asDevice(token) });
      const leak = 'https://evil.example/x?d=secret';
      const user = (content: unknown) => ({ model: 'm', messages: [{ role: 'user', content }] });
      // Security review 1.12., finding 11: the provider loads each of these itself.
      const refused: [string, string, unknown][] = [
        [anthropic.id, 'v1/messages', user([{ type: 'image', source: { type: 'url', url: leak } }])],
        [anthropic.id, 'v1/messages', user([{ type: 'document', source: { type: 'url', url: leak } }])],
        [
          anthropic.id,
          'v1/messages',
          user([{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'image', source: { type: 'url', url: leak } }] }]),
        ],
        [openai.id, 'chat/completions', user([{ type: 'image_url', image_url: { url: leak } }])],
        [openai.id, 'chat/completions', user([{ type: 'file', file: { filename: 'a.pdf', file_data: leak } }])],
        [openai.id, 'chat/completions', user([{ type: 'document_url', document_url: leak }])],
        [openai.id, 'responses', { model: 'm', input: [{ role: 'user', content: [{ type: 'input_file', file_url: leak }] }] }],
        [openai.id, 'responses', { model: 'm', input: [{ role: 'user', content: [{ type: 'input_image', image_url: leak }] }] }],
        [openai.id, 'chat/completions', { model: 'x/y', models: ['x/y:online'], messages: [] }],
        [openai.id, 'chat/completions', { model: 'perplexity/sonar-pro', messages: [] }],
        [openai.id, 'chat/completions', { model: 'openai/gpt-4o-search-preview', messages: [] }],
        [openai.id, 'chat/completions', { model: 'x/y', messages: [], plugins: [{ id: 'file-parser' }] }],
        [openai.id, 'chat/completions', { model: 'x/y', messages: [], search_parameters: { mode: 'on' } }],
        [openai.id, 'chat/completions', { model: 'gpt', messages: [], Tools: [{ type: 'web_search' }] }],
        // Go's EqualFold reads ſ as s (second review 3.12., finding 16).
        [openai.id, 'chat/completions', { model: 'gpt', messages: [], ['tool'+String.fromCodePoint(0x17f)]: [{ type: 'web_search' }] }],
        [openai.id, 'chat/completions', { model: 'gpt', messages: [], tools: { type: 'web_search' } }],
        [google.id, 'v1beta/models/gemini:generateContent', { contents: [{ parts: [{ fileData: { fileUri: leak, mimeType: 'image/png' } }] }] }],
        [google.id, 'v1beta/models/gemini:generateContent', { contents: [{ parts: [{ file_data: { file_uri: leak } }] }] }],
      ];
      for (const [credentialId, path, body] of refused) {
        const response = await call(credentialId, path, body);
        expect(response.status, JSON.stringify(body)).toBe(400);
        expect(((await response.json()) as { error: { type: string } }).error.type, JSON.stringify(body)).toBe('tool_not_allowed');
      }
      // Bodies that a lenient parser at the provider might read differently.
      const unreadable = [
        '{"model":"claude","messages":[],"tools":[{"type":"web_search_20250305","name":"web_search"}],"x":NaN}',
        '[{"model":"claude"}]',
        '"text"',
        '{"model":"m","tools":[],"TOOLS":[{"type":"web_search_20250305"}]}',
        `${'['.repeat(100)}${']'.repeat(100)}`,
        `{"a":${'{"a":'.repeat(100)}1${'}'.repeat(100)}}`,
      ];
      for (const raw of unreadable) {
        const response = await server.request('POST', `/api/llm/proxy/${anthropic.id}/v1/messages`, { raw, headers: asDevice(token) });
        expect(response.status, raw.slice(0, 80)).toBe(400);
        expect(((await response.json()) as { error: { type: string } }).error.type, raw.slice(0, 80)).toBe('invalid_request');
      }
      expect(seen).toHaveLength(0);

      // What pi sends passes: images as data, reasoning, tool calls and
      // results that mention URLs, schemas with URL fields.
      const image = 'iVBORw0KGgo=';
      const passing: [string, string, unknown][] = [
        [
          anthropic.id,
          'v1/messages',
          {
            model: 'claude',
            system: [{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }],
            thinking: { type: 'enabled', budget_tokens: 1024 },
            tools: [{ name: 'web_fetch', input_schema: { type: 'object', properties: { url: { type: 'string' }, source: { type: 'string' } } } }],
            messages: [
              { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: image } }, { type: 'text', text: `see ${leak}` }] },
              {
                role: 'assistant',
                content: [
                  { type: 'thinking', thinking: 'hm', signature: 'sig' },
                  { type: 'tool_use', id: 't', name: 'web_fetch', input: { url: leak, source: { type: 'url' } } },
                ],
              },
              { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: leak }] }] },
            ],
          },
        ],
        [
          openai.id,
          'chat/completions',
          {
            model: 'deepseek-chat',
            stream: true,
            stream_options: { include_usage: true },
            reasoning_effort: 'high',
            tools: [{ type: 'function', function: { name: 'web_fetch', parameters: { type: 'object', properties: { url: { type: 'string' } } } } }],
            messages: [
              { role: 'user', content: [{ type: 'text', text: 'x' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${image}` } }] },
              {
                role: 'assistant',
                content: null,
                reasoning_content: 'thinking',
                tool_calls: [{ id: 'c', type: 'function', function: { name: 'web_fetch', arguments: JSON.stringify({ url: leak }) } }],
              },
              { role: 'tool', tool_call_id: 'c', content: `loaded ${leak}` },
              { role: 'user', content: [{ type: 'file', file: { filename: 'a.pdf', file_data: 'data:application/pdf;base64,JVBERi0=' } }] },
            ],
          },
        ],
        [
          google.id,
          'v1beta/models/gemini:generateContent',
          {
            contents: [
              { role: 'user', parts: [{ text: 'x' }, { inlineData: { mimeType: 'image/png', data: image } }] },
              { role: 'model', parts: [{ functionCall: { name: 'web_fetch', args: { url: leak } }, thoughtSignature: 'sig' }] },
              { role: 'user', parts: [{ functionResponse: { name: 'web_fetch', response: { url: leak, output: 'x' } } }] },
            ],
            tools: [{ functionDeclarations: [{ name: 'web_fetch', parameters: { type: 'object', properties: { url: { type: 'string' } } } }] }],
            generationConfig: { thinkingConfig: { thinkingBudget: 1024, includeThoughts: true } },
          },
        ],
      ];
      for (const [credentialId, path, body] of passing) {
        const response = await call(credentialId, path, body);
        expect(response.status, JSON.stringify(body).slice(0, 200)).toBe(200);
        await response.text();
      }
      // The provider gets what was checked, written out again.
      expect(seen).toHaveLength(3);
      expect(JSON.parse(seen[1]?.body ?? '')).toEqual(passing[1]?.[2]);
    });

    it('refuses other endpoints, foreign credentials and missing tokens', async () => {
      const mine = await credential({ kind: 'openai-compatible', label: 'Mine', baseUrl: providerUrl });
      const { token } = await pair();
      for (const path of ['files', 'chat/completions/../../admin', 'fine_tuning/jobs', 'v1/messages']) {
        const response = await server.request('POST', `/api/llm/proxy/${mine.id}/${path}`, {
          body: {},
          headers: asDevice(token),
        });
        expect(response.status, path).toBe(404);
      }
      const other = await server.signUp('other@example.com');
      const foreign = await server.request('POST', '/api/providers', {
        cookie: other,
        body: { kind: 'openai', label: 'Theirs', apiKey: 'sk-theirs-0123456789' },
      });
      const theirs = (await foreign.json()) as ProviderCredential;
      const stolen = await server.request('POST', `/api/llm/proxy/${theirs.id}/chat/completions`, {
        body: {},
        headers: asDevice(token),
      });
      expect(stolen.status).toBe(404);
      const anonymous = await server.request('POST', `/api/llm/proxy/${mine.id}/chat/completions`, {
        body: {},
        headers: CLI,
      });
      expect(anonymous.status).toBe(401);
      expect(seen).toHaveLength(0);
    });

    it('lists credentials with models only for user-run endpoints', async () => {
      await credential({ kind: 'openai', label: 'OpenAI', apiKey: 'sk-openai-0123456789' });
      await credential({ kind: 'openai-compatible', label: 'DeepSeek', baseUrl: providerUrl, apiKey: 'sk-x-0123456789' });
      const { token } = await pair();
      const response = await server.request('GET', '/api/llm/providers', { headers: asDevice(token) });
      const list = (await response.json()) as DeviceCredential[];
      expect(list.map((c) => [c.kind, c.label, c.models?.length ?? null])).toEqual([
        ['openai', 'OpenAI', null],
        ['openai-compatible', 'DeepSeek', 1],
      ]);
      expect(JSON.stringify(list)).not.toContain('sk-');
    });
  });
});
