import { type DeviceCredential, memoryRef, memoryTextSchema, projectNameSchema, PROVIDERS, type ProviderKind, SEARCH_KINDS } from '@hearth/shared';
import { createHash } from 'node:crypto';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { type AppDeps, type DeviceEnv, requireDevice } from '../http/context.ts';
import { HttpError, notFound } from '../http/errors.ts';
import { DocumentError, readDocument, readDocumentSchema } from '../files/read.ts';
import { fileStore } from '../files/store.ts';
import { documentVectors } from '../files/vectors.ts';
import { ProviderRequestError } from '../llm.ts';
import { loadHelpers } from '../helpers/load.ts';
import { findCredential, listCredentialRows, resolveCredential } from '../services/credentials.ts';
import { chatFeatures } from '../services/features.ts';
import { loadSearchBackend } from '../services/settings.ts';
import { agentFetch, APPROVED_HOST_HEADER, URL_HEADER } from '../webfetch/agent.ts';
import { WebFetchError } from '../webfetch/errors.ts';
import { DEFAULT_WEB_FETCH_CONFIG, pageRequestSchema } from '../webfetch/tool.ts';
import { DEFAULT_SEARCH_ENDPOINTS, WebSearchError } from '../websearch/providers.ts';
import { SearchQuota } from '../websearch/quota.ts';
import { runSearch, searchModelText } from '../websearch/tool.ts';
import { memoryText } from '../memory/tool.ts';
import { clientBetas, deferredCall, parseRequestBody, providerSideTool, RequestBodyError } from '../llm-tools.ts';
import { boundDollars, callBound, callDollars, countsTokensOnly, googleModel, meterUsage, OutputMeter } from '../llm-usage.ts';
import { cacheKey, cheapestProvider, GenerationId, generationCost, meterBill, pinnedProvider, whenUnsettled } from '../openrouter.ts';
import { blockedHosts } from '../services/host-access.ts';
import { pinnedHost } from '../services/hosts.ts';
import { addCost, costGuard, type HeldCall } from '../services/costs.ts';
import type { Helpers } from '../helpers/openrouter.ts';
import { addMemory, removeMemory } from '../services/memories.ts';
import { listSkills, skillsContext } from '../services/skills.ts';
import { skillLang } from '../skills/builtin.ts';
import { findSkill, skillText } from '../skills/tool.ts';
import { assertEndpointAllowed } from './providers.ts';
import { defaultTemperature } from '../effort.ts';
import { catalogProvider } from '../pricing.ts';

/** What an agent's memory tools send (`pi/memory.ts`). */
const memoryRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('remember'), text: memoryTextSchema }).strict(),
  z.object({ action: z.literal('forget'), id: z.string().trim().min(1).max(64) }).strict(),
]);

/** What an agent sends to search: the same as the web chat's tool. */
const searchRequestSchema = z
  .object({ query: z.string().trim().min(1).max(400), kind: z.enum(SEARCH_KINDS).optional() })
  .strict();

/** Set by the gateway on every request: the agent's project (`PROJECT_HEADER` in `llm.rs`). */
const PROJECT_HEADER = 'x-hearth-project';

/**
 * The project an agent's request comes from. The gateway sets it and drops
 * any the agent sends; gateways before 0.1.17 send none, then the whole
 * device counts as before.
 *
 * @param c - The request.
 * @returns The project, or null for the device.
 * @throws {HttpError} 400 for a name no gateway sends.
 */
function projectOf(c: Context): string | null {
  const header = c.req.header(PROJECT_HEADER);
  if (header === undefined) {
    return null;
  }
  const parsed = projectNameSchema.safeParse(header);
  if (!parsed.success) {
    throw new HttpError(400, 'validation', `${PROJECT_HEADER} is no project name`);
  }
  return parsed.data;
}

/**
 * Wire protocol a provider kind speaks; decides allowed paths and how the key
 * is sent.
 */
type Protocol = 'openai' | 'anthropic' | 'google';

function protocolOf(kind: ProviderKind): Protocol {
  switch (kind) {
    case 'anthropic':
      return 'anthropic';
    case 'google':
      return 'google';
    default:
      return 'openai';
  }
}

// Only the endpoints harnesses need for chatting. Anything else (files,
// fine-tuning, batches, admin APIs) stays out of reach of a paired device.
const ALLOWED_PATHS: Record<Protocol, RegExp> = {
  openai: /^(chat\/completions|completions|responses|embeddings|models(\/[\w.:-]+)?)$/,
  anthropic: /^v1\/(messages(\/count_tokens)?|models(\/[\w.:-]+)?)$/,
  google: /^v1beta\/models(\/[\w.-]+(:(generateContent|streamGenerateContent|countTokens))?)?$/,
};

// Model lists are read, everything else is a call: one method per path, so
// a device cannot `DELETE` a fine-tuned model under `models/…`.
const LIST_PATHS: Record<Protocol, RegExp> = {
  openai: /^models(\/[\w.:-]+)?$/,
  anthropic: /^v1\/models(\/[\w.:-]+)?$/,
  google: /^v1beta\/models(\/[\w.-]+)?$/,
};

// Request headers a client may pass on; credentials are set by the server.
const FORWARDED_REQUEST_HEADERS = ['content-type', 'accept', 'anthropic-version', 'anthropic-beta', 'openai-beta'];

// Content-Encoding and Content-Length are dropped on purpose: fetch has
// already decompressed the body.
const FORWARDED_RESPONSE_HEADERS = ['content-type', 'cache-control', 'retry-after', 'request-id', 'x-request-id'];
const FORWARDED_RESPONSE_PREFIXES = ['x-ratelimit-', 'anthropic-ratelimit-'];

/**
 * Root the client's native paths are appended to. Clients of the Anthropic
 * and Google APIs include the version in their paths (`/v1/messages`,
 * `/v1beta/models/…`), OpenAI-style clients put it into the base URL, which
 * matches how the provider defaults are stored.
 */
function proxyRoot(kind: ProviderKind, baseUrl: string | null): string {
  const url = (baseUrl ?? PROVIDERS[kind].defaultBaseUrl ?? '').replace(/\/+$/, '');
  if (!url) {
    throw new HttpError(409, 'provider_error', 'No endpoint configured for this credential');
  }
  switch (protocolOf(kind)) {
    case 'anthropic':
      return url.replace(/\/v1$/, '');
    case 'google':
      return url.replace(/\/v1beta$/, '');
    case 'openai':
      return url;
  }
}

function authHeaders(protocol: Protocol, apiKey: string | null): Record<string, string> {
  if (!apiKey) {
    return {};
  }
  switch (protocol) {
    case 'anthropic':
      return { 'x-api-key': apiKey };
    case 'google':
      return { 'x-goog-api-key': apiKey };
    case 'openai':
      return { authorization: `Bearer ${apiKey}` };
  }
}

/**
 * LLM access for paired devices (`/api/llm`): which credentials there are,
 * and a pass-through to the providers that adds the stored key. Harnesses
 * speak their provider's native API, so features like streaming, reasoning
 * and prompt caching work unchanged; the key never leaves the server.
 *
 * @param deps - Application dependencies.
 * @returns Router to mount under `/api/llm`.
 */
export function llmRoutes(deps: AppDeps) {
  const { db } = deps.database;
  const { secretBox, llm } = deps;
  const webFetchConfig = { ...DEFAULT_WEB_FETCH_CONFIG, ...deps.webFetch };
  const searchEndpoints = { ...DEFAULT_SEARCH_ENDPOINTS, ...deps.webSearch };
  // The same daily quota of web searches as the account's chats.
  const searchQuota = deps.searchQuota ?? new SearchQuota(deps.config.searchesPerDay);

  /**
   * Why a tool of agents that calls helper models (Jev, embeddings) must not
   * run: the owner reached the daily cost limit. Null if it may.
   */
  async function overLimit(owner: string): Promise<string | null> {
    try {
      await costGuard(db).assert(owner);
      return null;
    } catch (error) {
      if (error instanceof HttpError && error.code === 'cost_limit') {
        return '[cost_limit] The daily cost limit of the hearth account is reached. Answer without this tool.';
      }
      throw error;
    }
  }

  /**
   * Counts what the helper models of a tool of agents cost: no reply
   * stores them (security review 1.12., finding 29).
   */
  async function bookHelpers(owner: string, helpers: Helpers | null): Promise<void> {
    await addCost(db, owner, helpers?.usage.reduce((sum, call) => sum + (call.cost?.total ?? 0), 0) ?? 0);
  }

  return new Hono<DeviceEnv>()
    .use(requireDevice(db))
    .get('/providers', async (c) => {
      const owner = c.get('owner');
      const rows = await listCredentialRows(db, owner.id);
      const credentials = await Promise.all(
        rows.map(async (row): Promise<DeviceCredential> => {
          let models: DeviceCredential['models'] = null;
          // Harnesses know the catalogs of the big providers; only user-run
          // endpoints need their model list from here.
          if (PROVIDERS[row.kind].userDefinedEndpoint) {
            try {
              await assertEndpointAllowed(db, owner, row.kind, row.baseUrl);
              models = await llm.listModels(resolveCredential(secretBox, row));
            } catch (error) {
              if (!(error instanceof ProviderRequestError || error instanceof HttpError)) {
                throw error;
              }
            }
          }
          return { id: row.id, kind: row.kind, label: row.label, baseUrl: row.baseUrl, models };
        }),
      );
      return c.json(credentials);
    })
    // `web_fetch` of agents. Under the proxy path because that is all the
    // gateway reaches (`http://llm.hearth/_web/fetch`); credential ids are
    // UUIDs, never `_web`. Only the gateway sets the approved host, see
    // `webfetch/agent.ts`.
    .post('/proxy/_web/fetch', async (c) => {
      const url = c.req.header(URL_HEADER);
      const approvedHost = c.req.header(APPROVED_HOST_HEADER);
      if (!url || !approvedHost) {
        throw new HttpError(400, 'validation', `${URL_HEADER} and ${APPROVED_HOST_HEADER} are required`);
      }
      if (!(await chatFeatures(db, c.get('owner').id)).webFetch) {
        return c.json({ error: 'Loading web pages is switched off in the settings of the hearth web app.' }, 403);
      }
      const request = pageRequestSchema.strict().parse(await c.req.json());
      const owner = c.get('owner').id;
      const limit = await overLimit(owner);
      if (limit) {
        return c.json({ error: limit }, 429);
      }
      const helpers = await loadHelpers(db, secretBox, owner, null, deps.helpers);
      // A research hit the server let through loads as its search found it.
      const target = deps.hub.researchHit(c.get('device').id, projectOf(c), url) ?? url;
      try {
        return c.json(await agentFetch(target, approvedHost, request, { config: webFetchConfig, helpers, signal: c.req.raw.signal }));
      } catch (error) {
        if (error instanceof WebFetchError) {
          return c.json({ error: error.message }, 422);
        }
        throw error;
      } finally {
        await bookHelpers(owner, helpers);
      }
    })
    // `web_search` of agents, only while a reply of the device runs in
    // research mode: the switch in the chat decides, not the agent.
    .post('/proxy/_web/search', async (c) => {
      const input = searchRequestSchema.parse(await c.req.json());
      const project = projectOf(c);
      const question = deps.hub.researchQuestion(c.get('device').id, project);
      if (question === null) {
        return c.json(
          { error: '[research_off] Research mode is off; the user can switch it on in the web chat. Answer without searching.' },
          403,
        );
      }
      const backend = await loadSearchBackend(db, secretBox, searchEndpoints);
      if (!backend) {
        return c.json({ error: '[not_configured] No search provider is set up on the hearth server.' }, 403);
      }
      const owner = c.get('owner').id;
      const limit = await overLimit(owner);
      if (limit) {
        return c.json({ error: limit }, 429);
      }
      const helpers = await loadHelpers(db, secretBox, owner, null, deps.helpers);
      try {
        const output = await runSearch(searchQuota.backend(backend, owner), input, { helpers, question }, c.req.raw.signal);
        // Reading the hits needs no question to the user (`_web/known`).
        deps.hub.researchFound(
          c.get('device').id,
          project,
          output.results.map((result) => result.url),
        );
        return c.json({ text: searchModelText(output), results: output.results.length, warnings: output.warnings });
      } catch (error) {
        if (error instanceof WebSearchError) {
          return c.json({ error: error.message }, error.code === 'quota' ? 429 : 422);
        }
        throw error;
      } finally {
        await bookHelpers(owner, helpers);
      }
    })
    // Asked by the gateway itself (agents cannot reach this path) before it
    // asks the user about the host of a `web_fetch`: a hit of a running
    // research reply loads without a question. 204 yes, 404 no.
    .post('/proxy/_web/known', async (c) => {
      const { url } = z.object({ url: z.string().max(4_000) }).parse(await c.req.json());
      return c.body(null, deps.hub.researchKnows(c.get('device').id, projectOf(c), url) ? 204 : 404);
    })
    // The memory tools of agents, under the proxy path like `_web/search`;
    // the memories belong to the device's owner.
    .post('/proxy/_memory', async (c) => {
      if (!(await chatFeatures(db, c.get('owner').id)).memory) {
        return c.json({ error: '[memory_off] The memory is switched off in the settings of the hearth web app.' }, 403);
      }
      const input = memoryRequestSchema.parse(await c.req.json());
      const owner = c.get('owner').id;
      try {
        if (input.action === 'remember') {
          const memory = await addMemory(db, owner, { text: input.text, source: 'agent' });
          const output = { ref: memoryRef(memory.id), text: memory.text, ...(memory.pending ? { pending: true } : {}) };
          return c.json({ ...output, modelText: memoryText('Remembered', output) });
        }
        const memory = await removeMemory(db, owner, input.id, 'agent');
        if (!memory) {
          return c.json({ error: `There is no memory [${input.id}].` }, 404);
        }
        const output = { ref: memoryRef(memory.id), text: memory.text };
        return c.json({ ...output, modelText: memoryText('Forgot', output) });
      } catch (error) {
        if (error instanceof HttpError) {
          return c.json({ error: error.message }, error.status);
        }
        throw error;
      }
    })
    // `use_skill` of agents (`pi/skills.ts`): one of the skills the device's
    // owner switched on, as the web chat's tool loads it. Only while a reply
    // of a web chat runs on the device, in the agent's own project, like
    // `_documents`: skills are the owner's own instructions, and an agent
    // started in the terminal or in another project has no chat that
    // offered them (security review 28.12., hint 16).
    .post('/proxy/_skills', async (c) => {
      const { name } = z.object({ name: z.string().trim().min(1).max(200) }).strict().parse(await c.req.json());
      if (deps.hub.runningSessions(c.get('device').id, projectOf(c)).length === 0) {
        return c.json({ error: 'Skills are available only while a reply of a web chat runs in this project.' }, 404);
      }
      const { skills } = skillsContext(await listSkills(db, c.get('owner').id, skillLang(c.req.header('accept-language'))));
      const skill = findSkill(skills, name);
      if (!skill) {
        const names = skills.map((item) => `"${item.name}"`).join(', ');
        return c.json({ error: names ? `There is no skill "${name}". The skills are: ${names}.` : 'The user has no skills switched on.' }, 404);
      }
      return c.json({ name: skill.name, modelText: skillText({ name: skill.name, instructions: skill.instructions }) });
    })
    // `read_document` of agents (`pi/documents.ts`): the documents of the
    // chats whose replies run on this device right now, searched like in the
    // web chat, with the vectors kept on the server.
    .post('/proxy/_documents', async (c) => {
      const request = readDocumentSchema.strict().parse(await c.req.json());
      const owner = c.get('owner').id;
      // Only the chats of the agent's own project (security review M6).
      const sessions = deps.hub.runningSessions(c.get('device').id, projectOf(c));
      const rows = await fileStore(db, deps.config).ofConversations(owner, sessions);
      const limit = await overLimit(owner);
      if (limit) {
        return c.json({ error: limit }, 429);
      }
      const helpers = await loadHelpers(db, secretBox, owner, null, deps.helpers);
      try {
        return c.json(await readDocument(rows, request, { helpers, vectors: documentVectors(db), signal: c.req.raw.signal }));
      } catch (error) {
        if (error instanceof DocumentError) {
          return c.json({ error: error.message }, 404);
        }
        throw error;
      } finally {
        await bookHelpers(owner, helpers);
      }
    })
    .all('/proxy/:credentialId/*', async (c) => {
      const owner = c.get('owner');
      const credentialId = c.req.param('credentialId');
      const row = await findCredential(db, owner.id, credentialId);
      if (!row) {
        throw notFound('Credential');
      }
      const protocol = protocolOf(row.kind);
      const prefix = `/api/llm/proxy/${credentialId}/`;
      const path = c.req.path.startsWith(prefix) ? c.req.path.slice(prefix.length) : '';
      if (!ALLOWED_PATHS[protocol].test(path)) {
        throw notFound('LLM endpoint');
      }
      if (c.req.method !== (LIST_PATHS[protocol].test(path) ? 'GET' : 'POST')) {
        return c.json({ error: { type: 'method_not_allowed', message: `${c.req.method} is not allowed on ${path}.` } }, 405);
      }
      await assertEndpointAllowed(db, owner, row.kind, row.baseUrl);
      const credential = resolveCredential(secretBox, row);

      const headers = new Headers(authHeaders(protocol, credential.apiKey));
      for (const name of FORWARDED_REQUEST_HEADERS) {
        const value = c.req.header(name);
        // Flags for provider-side tools are dropped with the tools below.
        const forwarded = value && name === 'anthropic-beta' ? clientBetas(value) : value;
        if (forwarded) {
          headers.set(name, forwarded);
        }
      }
      const method = c.req.method;
      const hasBody = method === 'POST';
      const root = proxyRoot(row.kind, row.baseUrl);
      const target = `${root}/${path}${new URL(c.req.url).search}`;
      const device = c.get('device').id;
      // Every call is read before it goes out: tools the provider runs itself
      // and content it loads from an address would reach the network around
      // the project's rules (see `llm-tools.ts`). What goes out is the
      // checked object written anew, so no parser at the provider can read
      // the body differently (duplicate keys, `NaN`).
      let request: Record<string, unknown> | null = null;
      if (hasBody) {
        try {
          request = parseRequestBody(await c.req.text());
        } catch (error) {
          if (error instanceof RequestBodyError) {
            return c.json({ error: { type: 'invalid_request', message: error.message } }, 400);
          }
          throw error;
        }
      }
      if (request !== null && asksUsage(row.kind, row.baseUrl, path, request)) {
        // Without it a stream names no usage, and the daily cost limit had
        // only the prompt to go by (security review 28.12., finding 6).
        const options = request.stream_options;
        request.stream_options = { ...(typeof options === 'object' && options !== null && !Array.isArray(options) ? options : {}), include_usage: true };
      }
      const text = request === null ? null : JSON.stringify(request);
      const serverTool = request === null ? null : providerSideTool(protocol, request);
      if (serverTool) {
        return c.json(
          {
            error: {
              type: 'tool_not_allowed',
              message: `Tools the provider runs itself (${serverTool.slice(0, 100)}) are not available to agents: they would reach the network around the project's rules.`,
            },
          },
          400,
        );
      }
      if (request !== null && deferredCall(request)) {
        return c.json(
          {
            error: {
              type: 'background_not_allowed',
              message: 'Calls the provider answers later (background) are not available to agents: the daily cost limit would never see what they cost.',
            },
          },
          400,
        );
      }

      // Model calls stop at the owner's daily cost limit, also those of
      // `hearth run`, whose cost the limit cannot see. Each holds what it
      // can cost at most while it runs (`CostGuard.holdCall`), and counts that
      // if its answer never says what it cost: thinking a provider keeps
      // hidden, or an answer the provider goes on writing after the agent
      // hung up, is billed all the same (re-check of the security review
      // 28.12., finding 1). Listing models and counting tokens are free.
      const guard = costGuard(db);
      // Google names the model in the path.
      const modelId = typeof request?.model === 'string' ? request.model : protocol === 'google' ? googleModel(path) : null;
      const free = method === 'GET' || countsTokensOnly(path);
      const pricing = free ? null : await deps.pricing.limitPrices(row.kind, row.baseUrl, modelId);
      const bound = !free && request !== null && text !== null ? callBound(protocol, path, request, text, pricing) : null;
      let held: HeldCall | null = null;
      if (method !== 'GET') {
        try {
          if (free) {
            await guard.assert(owner.id);
          } else {
            held = await guard.holdCall(owner.id, bound ? boundDollars(pricing, bound) : 0, c.req.raw.signal);
          }
        } catch (error) {
          if (error instanceof HttpError) {
            return c.json({ error: { type: error.code, message: error.message } }, error.status);
          }
          throw error;
        }
      }
      // OpenRouter tells what a call cut off before its usage cost, by the
      // id at the start of its answer.
      const generation = row.kind === 'openrouter' && !free ? new GenerationId() : null;

      /**
       * Counts a call whose answer did not say what it cost at its bound, or
       * at what passed by if that was more; OpenRouter's bill replaces it
       * once OpenRouter lists the call.
       */
      const countBound = (seen: number) => {
        if (bound) {
          const dollars = boundDollars(pricing, bound, seen);
          const id = generation?.id ?? null;
          if (dollars > 0 || id !== null) {
            const estimate = guard.estimate(owner.id, device, bound.input, Math.max(bound.output, seen), dollars, id !== null);
            if (id !== null) {
              void generationCost(root, credential.apiKey, id).then(
                (billed) => estimate.replace(billed),
                () => estimate.replace(null),
              );
            }
          }
        }
        held?.release();
      };

      // The hold ends with the answer once it is handed on; until then here.
      let handedOver = false;
      try {
        // Chat requests to OpenRouter go to the pinned host or the cheapest first.
        const routed =
          // Every way to call a model, so a pinned host holds for all of them
          // (second review 3.12., finding 18).
          text !== null && request !== null && row.kind === 'openrouter' && ['chat/completions', 'completions', 'responses'].includes(path)
            ? await route(text, request, device, owner.id, row.id)
            : null;
        const body = routed?.body ?? text;

        let upstream: Response;
        try {
          upstream = await fetch(target, {
            method,
            headers,
            ...(body !== null ? { body } : {}),
            redirect: 'error',
            signal: c.req.raw.signal,
          } as RequestInit);
        } catch (error) {
          // The agent hung up before the answer began. The provider has the
          // call by then, and one without a stream answers only at its end:
          // it may well have written all of it.
          if (c.req.raw.signal.aborted) {
            countBound(0);
          }
          const reason = error instanceof Error ? error.message : String(error);
          throw new HttpError(502, 'provider_error', `Provider not reachable: ${reason}`);
        }

        const responseHeaders = new Headers();
        upstream.headers.forEach((value, name) => {
          const lower = name.toLowerCase();
          if (
            FORWARDED_RESPONSE_HEADERS.includes(lower) ||
            FORWARDED_RESPONSE_PREFIXES.some((p) => lower.startsWith(p))
          ) {
            responseHeaders.set(name, value);
          }
        });
        // What the provider billed (OpenRouter says it in every answer) waits
        // for the agent's report of the call; see `agentCallCost`. Until an
        // agent reports it, the call counts against the daily limit on its
        // own: `hearth run` and an agent calling the model itself report
        // nothing (security review 1.12., finding 29). Answers without a bill
        // are priced from the catalog.
        const type = upstream.headers.get('content-type') ?? '';
        const stream = type.includes('text/event-stream');
        // Whether the answer said what the call cost; an answer the agent
        // stops reading before its end says nothing (second review 3.12.,
        // finding 4). Counting tokens is free.
        let settled = free;
        const readable = upstream.ok && upstream.body !== null && (stream || type.includes('application/json'));
        const metered =
          readable && upstream.body && protocol === 'openai'
            ? meterBill(
                upstream.body,
                stream,
                (bill) => {
                  settled = true;
                  deps.hub.bills.record(device, bill);
                  guard.direct(owner.id, device, bill.promptTokens, bill.completionTokens, bill.cost.total);
                  held?.release();
                  // The conversation's next call goes back to the host that has it cached.
                  if (routed?.conversation && bill.cost.host) {
                    deps.openRouter?.stick(routed.conversation.model, routed.conversation.key, bill.cost.host);
                  }
                },
                (tokens) => {
                  settled = true;
                  if (pricing?.input !== undefined && pricing.output !== undefined) {
                    const dollars = (tokens.promptTokens * pricing.input + tokens.completionTokens * pricing.output) / 1_000_000;
                    guard.direct(owner.id, device, tokens.promptTokens, tokens.completionTokens, dollars);
                  }
                  held?.release();
                },
              )
            : readable && upstream.body && protocol !== 'openai'
              ? // Anthropic and Google say only the tokens; the catalog prices them.
                meterUsage(upstream.body, stream, protocol, (tokens) => {
                  settled = true;
                  const dollars = pricing ? callDollars(pricing, tokens) : null;
                  if (dollars !== null) {
                    guard.direct(owner.id, device, tokens.input + tokens.cacheRead + tokens.cacheWrite, tokens.output, dollars);
                  }
                  held?.release();
                })
              : upstream.body;
        // What the model wrote counts if it was more than the bound: a
        // provider may write past what a call asked for.
        const output = new OutputMeter(stream);
        const counted =
          metered && upstream.ok && text !== null
            ? whenUnsettled(
                metered.pipeThrough(
                  new TransformStream<Uint8Array, Uint8Array>({
                    transform(chunk, controller) {
                      controller.enqueue(chunk);
                      output.push(chunk);
                      generation?.push(chunk);
                    },
                  }),
                ),
                () => settled,
                () => countBound(output.tokens()),
              )
            : metered;
        // An answer that is no success cost nothing; neither does one without a body.
        handedOver = counted !== metered;
        return new Response(counted, { status: upstream.status, headers: responseHeaders });
      } finally {
        if (!handedOver) {
          held?.release();
        }
      }
    });

  /**
   * An OpenRouter chat request with the conversation's cache key and the
   * host its owner pinned the model to. Without a pin, the cheapest hosts
   * go first, the host of the conversation's last call before them, unless
   * the admin turned that off or the request routes itself.
   */
  async function route(
    text: string,
    fields: Record<string, unknown>,
    device: string,
    owner: string,
    credentialId: string,
  ): Promise<{ body: string; conversation?: { model: string; key: string } }> {
    if (typeof fields.model !== 'string') {
      return { body: text };
    }
    const key = conversationKey(device, fields.messages);
    const changes: Record<string, unknown> = fields.prompt_cache_key === undefined ? { prompt_cache_key: cacheKey(key) } : {};
    // Agents get the same temperature as chats, unless they chose one.
    const temperature = defaultTemperature('openrouter', fields.model);
    if (temperature !== undefined && fields.temperature === undefined) {
      changes.temperature = temperature;
    }
    const pinned = await pinnedHost(db, owner, fields.model);
    if (pinned !== null) {
      return { body: JSON.stringify({ ...fields, ...changes, provider: pinnedProvider(fields.provider, pinned) }) };
    }
    const features = await chatFeatures(db, owner);
    if (!features.openRouterCheapest) {
      return { body: JSON.stringify({ ...fields, ...changes }) };
    }
    const conversation = { model: fields.model, key };
    const exclude = await blockedHosts(db, owner, credentialId, fields.model);
    const order = (await deps.openRouter?.order(fields.model, { noFourBit: features.openRouterNoFourBit, exclude }, key)) ?? null;
    const provider = cheapestProvider(fields.provider, order);
    return { body: JSON.stringify({ ...fields, ...changes, ...(provider ? { provider } : {}) }), conversation };
  }
}

/**
 * Whether a call to the pass-through asks the provider to name its usage at
 * the end of a stream: Chat Completions streams of OpenAI, DeepSeek and
 * OpenRouter, which document `stream_options.include_usage`. Endpoints the
 * catalog does not know might refuse an unknown field, and their calls do
 * not count against the limit anyway.
 *
 * @param kind - Credential kind.
 * @param baseUrl - Its custom endpoint, if any.
 * @param path - The provider path of the call.
 * @param request - The checked request body.
 * @returns Whether to set `include_usage`.
 */
export function asksUsage(kind: ProviderKind, baseUrl: string | null, path: string, request: Record<string, unknown>): boolean {
  if (request.stream !== true || !['chat/completions', 'completions'].includes(path)) {
    return false;
  }
  const provider = catalogProvider(kind, baseUrl);
  return kind === 'openrouter' || provider === 'openai' || provider === 'deepseek';
}

/**
 * Names an agent's conversation by its first user message: the request
 * carries no session, but every call of a conversation starts the same way,
 * and two conversations rarely do.
 *
 * @param device - The device the agent runs on.
 * @param messages - The request's messages.
 * @returns The name.
 */
export function conversationKey(device: string, messages: unknown): string {
  const first = Array.isArray(messages) ? messages.find((message) => (message as { role?: unknown } | null)?.role === 'user') : undefined;
  return `${device}:${createHash('sha256').update(JSON.stringify(first ?? null)).digest('hex').slice(0, 32)}`;
}
