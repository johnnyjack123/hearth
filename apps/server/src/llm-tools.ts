/**
 * Provider-side tools in requests that devices send through the LLM
 * pass-through. Providers run some tools themselves: Anthropic's MCP
 * connector and web fetch, OpenAI's MCP and web search, Gemini's URL context,
 * OpenRouter's web plugin. Each makes the provider connect to a host the
 * request names, around the project's network rules and its gateway
 * (security review M1, 3.11.). Agents run their tools in the container, so
 * they only ever need tools the client executes.
 *
 * Content can do the same: an image, document or file given by URL is loaded
 * by the provider, with whatever the agent put into the query (security
 * review 1.12., finding 11). Only inline data passes.
 */

/** Anthropic tool types the client runs itself (pi's are plain custom tools). */
const ANTHROPIC_CLIENT_TOOL = /^(custom|(bash|text_editor|computer|memory)_\d{8})$/;

/** OpenAI tool types the client runs itself, in Chat Completions and Responses. */
const OPENAI_CLIENT_TOOLS = new Set(['function', 'custom']);

/** Gemini tool fields for functions the client runs itself (keys in lower case). */
const GOOGLE_CLIENT_TOOL_FIELDS = new Set(['functiondeclarations', 'function_declarations']);

/** Beta flags of Anthropic that unlock provider-side tools or files. */
const ANTHROPIC_SERVER_BETA = /mcp|web-fetch|web-search|code-execution|files-api|skills|container/i;

/**
 * Models that search the web for every answer: OpenRouter's `:online`
 * variants, Perplexity's Sonar, OpenAI's search and deep research models.
 */
const SEARCH_MODEL = /:online\b|sonar|search/i;

/** Anthropic content sources that carry their content inline. */
const INLINE_SOURCES = new Set(['base64', 'text', 'content']);

/**
 * Fields whose content the provider takes as data, never as content to
 * load: JSON schemas of tools and answers, the arguments of tool calls and
 * the results of Gemini's function calls. Inside, a field called `url` or
 * `source` is the agent's own business (pi's `web_fetch` has one).
 */
const OPAQUE_FIELDS = new Set([
  'input_schema',
  'parameters',
  'parametersjsonschema',
  'parameters_json_schema',
  'schema',
  'json_schema',
  'responseschema',
  'response_schema',
  'responsejsonschema',
  'response_json_schema',
  'args',
  'arguments',
  'response',
]);

/** Deeper bodies are no request a harness writes; walking them costs stack. */
const MAX_DEPTH = 64;

/** Why a request body cannot go to the provider: it cannot be checked. */
export class RequestBodyError extends Error {}

function objectOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * A key as a lenient reader compares it: without case, and with the letters
 * Go's `EqualFold` matches to ASCII (`ſ` is `s`, the Kelvin sign `k`), so
 * `Toolſ` counts as `tools` (second review 3.12., finding 16).
 */
function foldKey(key: string): string {
  return key.toLowerCase().replace(/\u{17F}/gu, 's').replace(/\u{212A}/gu, 'k');
}

/**
 * A field regardless of case. Some providers read keys without case (Go's
 * `encoding/json` does), so `Tools` counts as `tools`; bodies with both
 * never get here (`parseRequestBody`).
 *
 * @param object - A checked request body or a part of it.
 * @param name - The field's name in lower case.
 * @returns Its value, or undefined.
 */
export function field(object: Record<string, unknown>, name: string): unknown {
  for (const [key, value] of Object.entries(object)) {
    if (foldKey(key) === name) {
      return value;
    }
  }
  return undefined;
}

/**
 * Parses a request body for the pass-through. Only a JSON object passes, no
 * deeper than `MAX_DEPTH` and without two keys that differ only in case: a
 * provider's parser must read exactly what was checked. The caller sends
 * the object written out again, never the original text, so duplicate keys,
 * `NaN` and the like that lenient parsers accept never reach the provider.
 *
 * @param text - The body as the device sent it.
 * @returns The parsed object.
 * @throws {RequestBodyError} If the body is no such object.
 */
export function parseRequestBody(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new RequestBodyError('The body is no valid JSON.');
  }
  const object = objectOf(value);
  if (!object) {
    throw new RequestBodyError('The body is no JSON object.');
  }
  // Iterative, so a deep body cannot overflow the stack before it is refused.
  const pending: [unknown, number][] = [[object, 1]];
  while (pending.length > 0) {
    const [current, depth] = pending.pop() as [unknown, number];
    if (!current || typeof current !== 'object') {
      continue;
    }
    if (depth > MAX_DEPTH) {
      throw new RequestBodyError(`The body is nested deeper than ${MAX_DEPTH} levels.`);
    }
    const children = Array.isArray(current) ? current : Object.values(current);
    if (!Array.isArray(current)) {
      const keys = new Set<string>();
      for (const key of Object.keys(current)) {
        const lower = foldKey(key);
        if (keys.has(lower)) {
          throw new RequestBodyError(`The body has the key "${key.slice(0, 40)}" twice.`);
        }
        keys.add(lower);
      }
    }
    for (const child of children) {
      pending.push([child, depth + 1]);
    }
  }
  return object;
}

function toolsOf(request: Record<string, unknown>): Record<string, unknown>[] | null {
  const tools = field(request, 'tools');
  if (tools === undefined) {
    return [];
  }
  return Array.isArray(tools) ? tools.map((tool) => objectOf(tool) ?? {}) : null;
}

/** Whether a string names something other than inline data. */
function isAddress(value: string): boolean {
  return !/^\s*data:/i.test(value);
}

/**
 * The first part of a request whose content the provider would load from an
 * address: a field ending in `url` or `uri` that is not a `data:` URL (OpenAI
 * `image_url`, Responses `file_url`, Mistral `document_url`, Gemini
 * `fileUri`), a `file_data` with a scheme other than `data:` (OpenRouter
 * loads PDFs from there), Gemini's `fileData` and Anthropic sources other
 * than inline ones.
 *
 * @param request - The parsed request body.
 * @returns A short name of the part, or null if all content is inline.
 */
function contentAddress(request: Record<string, unknown>): string | null {
  const pending: unknown[] = [request];
  while (pending.length > 0) {
    const current = pending.pop();
    if (Array.isArray(current)) {
      for (const entry of current) {
        pending.push(entry);
      }
      continue;
    }
    const object = objectOf(current);
    if (!object) {
      continue;
    }
    const type = field(object, 'type');
    for (const [key, value] of Object.entries(object)) {
      const lower = foldKey(key);
      if (OPAQUE_FIELDS.has(lower)) {
        continue;
      }
      // The input of a tool call is the agent's own data (Anthropic `tool_use`).
      if (lower === 'input' && typeof type === 'string' && /tool_use$/i.test(type)) {
        continue;
      }
      if (/ur[il]$/.test(lower) && typeof value === 'string' && isAddress(value)) {
        return key;
      }
      if (lower === 'file_data' || lower === 'filedata') {
        if (typeof value === 'string' ? /^\s*[a-z][a-z0-9+.-]*:/i.test(value) && isAddress(value) : value !== null) {
          return key;
        }
      }
      if (lower === 'source') {
        const source = objectOf(value);
        const kind = source ? field(source, 'type') : undefined;
        if (source && !(typeof kind === 'string' && INLINE_SOURCES.has(kind.toLowerCase()))) {
          return `source: ${String(kind ?? 'without type').slice(0, 40)}`;
        }
      }
      if (value && typeof value === 'object') {
        pending.push(value);
      }
    }
  }
  return null;
}

/**
 * The first provider-side tool a request asks for, or content the provider
 * would load from an address.
 *
 * @param protocol - The wire protocol of the credential.
 * @param request - The parsed request body (`parseRequestBody`).
 * @returns A short name of the tool or field, or null if the request only has client tools and inline content.
 */
export function providerSideTool(protocol: 'openai' | 'anthropic' | 'google', request: Record<string, unknown>): string | null {
  const tools = toolsOf(request);
  if (tools === null) {
    return 'tools that are no list';
  }
  const tool = ((): string | null => {
    switch (protocol) {
      case 'anthropic': {
        for (const name of ['mcp_servers', 'container']) {
          if (field(request, name) !== undefined) {
            return name;
          }
        }
        const entry = tools.find((candidate) => {
          const type = field(candidate, 'type');
          return type !== undefined && !(typeof type === 'string' && ANTHROPIC_CLIENT_TOOL.test(type));
        });
        return entry ? String(field(entry, 'type')) : null;
      }
      case 'google': {
        for (const entry of tools) {
          const other = Object.keys(entry).find((key) => !GOOGLE_CLIENT_TOOL_FIELDS.has(key.toLowerCase()));
          if (other) {
            return other;
          }
        }
        return null;
      }
      case 'openai': {
        // xAI's live search, OpenAI's web search, OpenRouter's plugins (web
        // search, file parsing) all reach the network for the model.
        for (const name of ['web_search_options', 'search_parameters', 'plugins']) {
          if (field(request, name) !== undefined) {
            return name;
          }
        }
        const model = field(request, 'model');
        if (typeof model === 'string' && SEARCH_MODEL.test(model)) {
          return model;
        }
        // OpenRouter's fallback models are models just the same.
        const models = field(request, 'models');
        if (models !== undefined) {
          if (!Array.isArray(models) || models.some((entry) => typeof entry !== 'string')) {
            return 'models that are no list of names';
          }
          const search = models.find((entry: string) => SEARCH_MODEL.test(entry));
          if (search !== undefined) {
            return search;
          }
        }
        const entry = tools.find((candidate) => {
          const type = field(candidate, 'type');
          return !(typeof type === 'string' && OPENAI_CLIENT_TOOLS.has(type));
        });
        return entry ? String(field(entry, 'type') ?? 'tool without type') : null;
      }
    }
  })();
  return tool ?? contentAddress(request);
}

/**
 * Whether a request asks the provider to answer later, out of sight of the
 * pass-through: OpenAI's Responses API takes `background: true`, answers at
 * once with `usage: null` and bills the answer when it ran. The daily cost
 * limit would never see that cost, and nothing an agent needs works that
 * way (re-check of the security review 28.12., finding 1).
 *
 * @param request - The parsed request body (`parseRequestBody`).
 * @returns The field's name, or null if the call answers now.
 */
export function deferredCall(request: Record<string, unknown>): string | null {
  const background = field(request, 'background');
  return background === undefined || background === null || background === false ? null : 'background';
}

/**
 * Anthropic's beta header without the flags for provider-side tools.
 *
 * @param value - The header as the client sent it.
 * @returns The flags left, or null if none are.
 */
export function clientBetas(value: string): string | null {
  const kept = value
    .split(',')
    .map((flag) => flag.trim())
    .filter((flag) => flag && !ANTHROPIC_SERVER_BETA.test(flag));
  return kept.length > 0 ? kept.join(',') : null;
}
