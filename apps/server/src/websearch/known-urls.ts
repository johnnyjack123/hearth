/**
 * URLs that research mode loads without asking: they came from a search
 * provider, not from the model. A URL the model writes itself could carry
 * parts of the chat to whoever runs the host; one it found was written by a
 * third party who never saw the chat.
 *
 * That only holds for the URL as found. Variants that carry nothing count as
 * found too, because models tidy URLs up: http or https, with or without
 * `www.` and a trailing slash, without tracking parameters. The query stays
 * exactly as found otherwise, raw and in order: a model choosing which of a
 * page's parameters to keep (or how to spell them) could spell out the chat
 * a bit at a time (security review H3, 3.11.).
 *
 * What loads is the URL as found, never the model's variant: the choice of
 * variant (how many slashes) would carry bits too. Links on loaded pages do
 * not count, and a host loads at most {@link MAX_LOADS_PER_HOST} times per
 * reply without asking: a page of the attacker could list a link for every
 * letter of the chat, and the model would spell it out by which it loads
 * (security review 1.12., finding 12).
 */
import { WEB_SEARCH_TOOL } from '@hearth/shared';
import type { ChatMessage } from '../services/conversations.ts';

/** Loads per host and reply that need no question; one set holds one reply. */
export const MAX_LOADS_PER_HOST = 3;

/**
 * Loads without asking per reply over all sites: each choice of a page can
 * carry a few bits, so their number stays small (second review 3.12.,
 * finding 8).
 */
export const MAX_LOADS_PER_REPLY = 12;

function parse(raw: string | URL): URL | null {
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** The host without `www.` and trailing dot: what counts as the same page's host. */
function siteOf(url: URL): string {
  return url.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
}

/**
 * The registered domain a host belongs to, roughly (`a.b.example.com` and
 * `example.com`; `x.example.co.uk` and `example.co.uk`): what counts as the
 * same site. Subdomains of one site each had three loads before (second
 * review 3.12., finding 8).
 */
function domainOf(url: URL): string {
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (/^[\d.]+$/.test(host) || host.includes(':') || host.startsWith('[')) {
    return host;
  }
  const labels = host.split('.');
  // Two-letter country endings with a short second level: co.uk, com.au.
  const keep = labels.length >= 3 && (labels.at(-1)?.length ?? 0) === 2 && (labels.at(-2)?.length ?? 0) <= 3 ? 3 : 2;
  return labels.slice(-keep).join('.');
}

/** The host compared as the gateway does: without case and trailing dot. */
function exactHost(url: URL): string {
  return url.hostname.toLowerCase().replace(/\.$/, '');
}

/** Host, port and path, without scheme, `www.` and trailing slash. */
function pageKey(url: URL): string {
  const port = url.port && url.port !== (url.protocol === 'https:' ? '443' : '80') ? `:${url.port}` : '';
  return `${siteOf(url)}${port}${url.pathname.replace(/\/+$/, '')}`;
}

/**
 * The query's parameters as written, empty ones included: decoding would
 * let `%41` and `A` count alike, and the choice between them carry a bit.
 */
function parameters(url: URL): string[] {
  return url.search ? url.search.slice(1).split('&') : [];
}

/** Parameters that only say where a link came from; a model may leave them out. */
const TRACKING = /^(utm_[a-z]+|fbclid|gclid|dclid|gbraid|wbraid|msclkid|yclid|igshid|mc_cid|mc_eid|_ga|_gl|ref_src)(=|$)/i;

/** Whether `wanted` is `found` with some tracking parameters left out, in the same order. */
function sameQuery(found: string[], wanted: string[]): boolean {
  let next = 0;
  for (const parameter of found) {
    if (parameter === wanted[next]) {
      next += 1;
    } else if (!TRACKING.test(parameter)) {
      return false;
    }
  }
  return next === wanted.length;
}

/** See the module comment. */
export class KnownUrls {
  /** Per page key: the URLs found for it, with their query parameters. */
  readonly #pages = new Map<string, { href: string; parameters: string[] }[]>();
  /** Per site: how often it loaded without asking. */
  readonly #loads = new Map<string, number>();

  /**
   * Remembers a URL from a search result.
   *
   * @param raw - The URL.
   */
  add(raw: string): void {
    const url = parse(raw);
    if (!url) {
      return;
    }
    url.hash = '';
    const key = pageKey(url);
    const found = this.#pages.get(key) ?? [];
    if (!found.some((entry) => entry.href === url.href)) {
      found.push({ href: url.href, parameters: parameters(url) });
      this.#pages.set(key, found);
    }
  }

  /**
   * The found URL a requested one stands for.
   *
   * @param url - URL the model wants to load.
   * @returns The URL as found, if the requested one is it or a variant of
   *   it that carries nothing; null otherwise.
   */
  match(url: URL): string | null {
    return this.#matches(url)[0]?.href ?? null;
  }

  /**
   * The found URL to load without asking, counted against the site's
   * {@link MAX_LOADS_PER_HOST} loads of this reply.
   *
   * @param url - URL the model wants to load.
   * @param options - `sameHost` for agents: the gateway checked the host as
   *   the model wrote it, so only a hit on exactly that host may load.
   * @returns The URL as found, or null if the user has to be asked.
   */
  claim(url: URL, options: { sameHost?: boolean } = {}): string | null {
    const found = this.#matches(url).find((entry) => !options.sameHost || exactHost(new URL(entry.href)) === exactHost(url));
    const site = domainOf(url);
    const loads = this.#loads.get(site) ?? 0;
    const total = [...this.#loads.values()].reduce((sum, count) => sum + count, 0);
    if (!found || loads >= MAX_LOADS_PER_HOST || total >= MAX_LOADS_PER_REPLY) {
      return null;
    }
    this.#loads.set(site, loads + 1);
    return found.href;
  }

  #matches(url: URL): { href: string; parameters: string[] }[] {
    const wanted = parameters(url);
    return (this.#pages.get(pageKey(url)) ?? []).filter((entry) => sameQuery(entry.parameters, wanted));
  }

  /**
   * A found URL that looks like the requested one, so the user can compare
   * them: same page with other parameters, else the same host with the
   * longest common path.
   *
   * @param url - URL the model wants to load.
   * @returns The URL, or null if nothing on that host was found.
   */
  similar(url: URL): string | null {
    const key = pageKey(url);
    const wanted = parameters(url);
    const samePage = this.#pages.get(key) ?? [];
    if (samePage.length > 0) {
      const shared = (entry: { parameters: string[] }) => wanted.filter((parameter) => entry.parameters.includes(parameter)).length;
      return samePage.reduce((best, entry) => (shared(entry) > shared(best) ? entry : best)).href;
    }
    const host = key.split('/')[0] ?? '';
    let best: { href: string; score: number } | null = null;
    for (const [page, entries] of this.#pages) {
      if (page.split('/')[0] !== host) {
        continue;
      }
      let score = 0;
      while (score < Math.min(page.length, key.length) && page[score] === key[score]) {
        score += 1;
      }
      const entry = entries[0];
      if (entry && (!best || score > best.score)) {
        best = { href: entry.href, score };
      }
    }
    return best?.href ?? null;
  }

  /**
   * The URLs of a conversation's earlier searches.
   *
   * @param messages - Stored messages; tool parts only come from the server,
   *   except in imported messages, which came from a file and are left out.
   * @returns The set.
   */
  static fromMessages(messages: ChatMessage[]): KnownUrls {
    const known = new KnownUrls();
    for (const message of messages) {
      if (message.role !== 'assistant' || message.metadata?.imported !== undefined) {
        continue;
      }
      for (const part of message.parts) {
        if (!('state' in part) || part.state !== 'output-available') {
          continue;
        }
        const output = (part as { output?: unknown }).output as Record<string, unknown> | undefined;
        if (part.type === `tool-${WEB_SEARCH_TOOL}` && Array.isArray(output?.results)) {
          for (const result of output.results as { url?: unknown }[]) {
            if (typeof result?.url === 'string') {
              known.add(result.url);
            }
          }
        }
      }
    }
    return known;
  }
}
