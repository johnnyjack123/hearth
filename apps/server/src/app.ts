import path from 'node:path';
import { MAX_IMPORT_CHAT_BYTES } from '@hearth/shared';
import { FsGuardError, type Guard } from 'fsguard';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { csrf } from 'hono/csrf';
import { createMiddleware } from 'hono/factory';
import { logger } from 'hono/logger';
import { secureHeaders } from 'hono/secure-headers';
import { getMimeType } from 'hono/utils/mime';
import { WEB_ROOT } from './files/guard.ts';
import { peerAddress, ProxyHints, resolveClientIp } from './http/client-ip.ts';
import { type AppDeps, type AppEnv, requireUser } from './http/context.ts';
import { HttpError, handleError, notFound } from './http/errors.ts';
import { withHeartbeat } from './http/heartbeat.ts';
import { appTemplateRoutes } from './routes/app-templates.ts';
import { authRoutes } from './routes/auth.ts';
import { conversationRoutes } from './routes/conversations.ts';
import { deviceRoutes, deviceSelfRoutes, pairingRoutes } from './routes/devices.ts';
import { fileRoutes } from './routes/files.ts';
import { llmRoutes } from './routes/llm.ts';
import { costRoutes } from './routes/costs.ts';
import { featureRoutes } from './routes/features.ts';
import { memoryRoutes } from './routes/memories.ts';
import { artifactRoutes } from './routes/artifacts.ts';
import { adminSkillRoutes, skillRoutes } from './routes/skills.ts';
import { suggestionRoutes } from './routes/suggestions.ts';
import { openRouterRoutes } from './routes/openrouter.ts';
import { tagRoutes } from './routes/tags.ts';
import { transferRoutes } from './routes/transfer.ts';
import { providerRoutes } from './routes/providers.ts';
import { adminSettingsRoutes, publicSettingsRoutes } from './routes/settings.ts';
import { OpenRouterRouting } from './openrouter.ts';
import { HostProber } from './openrouter-access.ts';
import { SearchQuota } from './websearch/quota.ts';
import { ActivityTracker } from './http/activity.ts';
import { adminActivityRoutes } from './routes/activity.ts';
import { ActiveStreams } from './streams.ts';
import { LiveEvents } from './events.ts';
import { eventRoutes } from './routes/events.ts';
import { SERVER_COMMIT, SERVER_VERSION } from './version.ts';

// `/api/devices` (session) must not match, `/api/device` (token) must.
const TOKEN_ROUTES = /^\/api\/(pairing|device|llm)(\/|$)/;

/**
 * A line of the request log without the query of its URL: queries hold
 * what users search their chats for (security review 1.12., hint 59).
 *
 * @param line - The line as Hono's logger writes it.
 * @returns The line without `?…`.
 */
export function withoutQuery(line: string): string {
  return line.replace(/\?\S*/, '');
}

/**
 * Options for {@link createApp}.
 */
export interface CreateAppOptions {
  /** Log every request to stdout. Off in tests. */
  logRequests?: boolean;
}

/**
 * Builds the HTTP application: auth, JSON API and, if a web build is
 * configured, the single-page app.
 *
 * @param given - Application dependencies.
 * @param options - See {@link CreateAppOptions}.
 * @returns The Hono app; pass `app.fetch` to a server or call `app.request` in tests.
 */
export function createApp(given: AppDeps, options: CreateAppOptions = {}) {
  // One routing for chats and the agents' pass-through, so both share its lists.
  const deps: AppDeps = {
    ...given,
    openRouter: given.openRouter ?? new OpenRouterRouting(),
    hostProber: given.hostProber ?? new HostProber(),
    streams: given.streams ?? new ActiveStreams(),
    activity: given.activity ?? new ActivityTracker(),
    events: given.events ?? new LiveEvents(),
    searchQuota: given.searchQuota ?? new SearchQuota(given.config.searchesPerDay),
  };
  const app = new Hono<AppEnv>();
  app.onError(handleError);

  if (options.logRequests) {
    // Without queries: they hold what users search their chats for
    // (security review 1.12., hint 59).
    app.use(logger((line, ...rest) => console.log(withoutQuery(line), ...rest)));
  }
  // nginx, and with it Nginx Proxy Manager, buffers responses by default: a
  // streamed answer would reach the browser only at its end. This header
  // switches that off per response, without settings in the proxy.
  // Long replies pause for longer than a proxy waits: comment lines keep
  // them open (`withHeartbeat`). The LLM pass-through stays byte for byte as
  // the provider sent it.
  app.use(async (c, next) => {
    await next();
    if (c.res.headers.get('content-type')?.startsWith('text/event-stream')) {
      const body = c.res.body && !c.req.path.startsWith('/api/llm/') ? withHeartbeat(c.res.body) : c.res.body;
      // A new response: headers of a fetched one are immutable.
      c.res = new Response(body, c.res);
      c.res.headers.set('X-Accel-Buffering', 'no');
    }
  });
  const proxies = deps.config.trustedProxies;
  const proxyHints = proxies ? new ProxyHints(proxies) : null;
  app.use((c, next) => {
    const peer = peerAddress(c);
    const forwardedFor = c.req.header('x-forwarded-for');
    proxyHints?.see(peer, forwardedFor);
    c.set('clientIp', proxies ? resolveClientIp(peer, forwardedFor, proxies) : peer);
    return next();
  });
  const appHeaders = secureHeaders({
    // The SPA is built with hashed assets and no inline scripts. Shiki's
    // highlighter compiles WebAssembly, which needs 'wasm-unsafe-eval'
    // (it does not allow JavaScript eval).
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'wasm-unsafe-eval'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
      fontSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      frameAncestors: ["'none'"],
      // `default-src` does not cover these: a form in model output (a
      // Mermaid label) could post the chat elsewhere, a `<base>` move
      // relative links (security review 1.12., finding 34).
      formAction: ["'none'"],
      baseUri: ["'none'"],
      objectSrc: ["'none'"],
    },
  });
  // Uploaded files are the users' own bytes: nothing in them may run, also
  // when a browser opens one directly. secureHeaders overwrites the policy a
  // route sets, so these paths get their own.
  const fileHeaders = secureHeaders({ contentSecurityPolicy: { defaultSrc: ["'none'"], sandbox: [] } });
  app.use((c, next) => (c.req.path.startsWith('/api/files/') ? fileHeaders(c, next) : appHeaders(c, next)));
  const csrfProtection = csrf({ origin: deps.config.trustedOrigins });
  app.use('/api/*', (c, next) =>
    // Device routes authenticate with a bearer token or not at all, never
    // with the session cookie, so a cross-site request gains nothing there;
    // and CLI clients send no Origin header.
    TOKEN_ROUTES.test(c.req.path) ? next() : csrfProtection(c, next),
  );

  // Every body is limited before a route reads it: Hono reads a whole body
  // into memory, and 96 MB at a JSON route cost the server 187 MB (security
  // review 1.12., finding 28). Uploads keep their own limit in the route.
  const tooLarge = () => {
    throw new HttpError(413, 'validation', 'Request body too large');
  };
  const limits = {
    agentTools: bodyLimit({ maxSize: 64 * 1024, onError: tooLarge }),
    passThrough: bodyLimit({ maxSize: 32 * 1024 * 1024, onError: tooLarge }),
    device: bodyLimit({ maxSize: 4 * 1024 * 1024, onError: tooLarge }),
    json: bodyLimit({ maxSize: 1024 * 1024, onError: tooLarge }),
    importedChat: bodyLimit({ maxSize: MAX_IMPORT_CHAT_BYTES, onError: tooLarge }),
  };
  app.use('/api/*', (c, next) => {
    const path = c.req.path;
    if (path === '/api/files' || path.startsWith('/api/files/') || path === '/api/transfer/files') {
      return next();
    }
    // One chat of an import, without its files' bytes.
    if (path === '/api/transfer/chats') {
      return limits.importedChat(c, next);
    }
    // `_web/fetch`, `_memory` … below the pass-through: credential ids never start with `_`.
    if (path.startsWith('/api/llm/proxy/_')) {
      return limits.agentTools(c, next);
    }
    if (path.startsWith('/api/llm/')) {
      return limits.passThrough(c, next);
    }
    if (path.startsWith('/api/device/')) {
      return limits.device(c, next);
    }
    return limits.json(c, next);
  });

  app.get('/api/health', (c) => c.json({ ok: true, version: SERVER_VERSION, commit: SERVER_COMMIT }));
  app.route('/api/auth', authRoutes(deps));
  app.route('/api/settings', publicSettingsRoutes(deps));
  // Device routes bring their own auth (pairing: none, device token) and
  // must be registered before the session-protected `api` router.
  app.route('/api/pairing', pairingRoutes(deps));
  app.route('/api/device', deviceSelfRoutes(deps));
  app.route('/api/llm', llmRoutes(deps));

  const api = new Hono<AppEnv>();
  api.use(requireUser(deps.auth, (user) => deps.activity?.touch(user.id)));
  const { providers, models } = providerRoutes(deps);
  api.route('/providers', providers);
  api.route('/models', models);
  api.route('/conversations', conversationRoutes(deps));
  api.route('/files', fileRoutes(deps));
  api.route('/devices', deviceRoutes(deps));
  api.route('/app-templates', appTemplateRoutes(deps));
  api.route('/memories', memoryRoutes(deps));
  api.route('/skills', skillRoutes(deps));
  api.route('/suggestions', suggestionRoutes(deps));
  api.route('/costs', costRoutes(deps));
  api.route('/openrouter', openRouterRoutes(deps));
  api.route('/tags', tagRoutes(deps));
  api.route('/events', eventRoutes(deps));
  api.route('/features', featureRoutes(deps));
  api.route('/admin/settings', adminSettingsRoutes(deps));
  api.route('/admin/activity', adminActivityRoutes(deps));
  api.route('/admin/skills', adminSkillRoutes(deps));
  api.route('/artifacts', artifactRoutes(deps));
  api.route('/transfer', transferRoutes(deps));
  app.route('/api', api);

  app.all('/api/*', () => {
    throw notFound('Endpoint');
  });

  if (deps.config.webDist) {
    mountWebApp(app, deps.config.webDist, deps.config.files);
  }
  return app;
}

function mountWebApp(app: Hono<AppEnv>, webDist: string, files: Guard): void {
  let indexSource: string;
  try {
    indexSource = files.readTextSync(path.join(webDist, 'index.html'));
  } catch (error) {
    if (!(error instanceof FsGuardError)) {
      throw error;
    }
    console.warn(`[http] web build not readable at ${webDist} (${error.code}); serving API only`);
    return;
  }
  // The page learns which build it is: once the server announces another one
  // (`/api/events`), it offers to reload.
  const build = (SERVER_COMMIT ?? SERVER_VERSION).replace(/[^\w.+-]/g, '');
  const indexHtml = indexSource.replace('<head>', `<head>\n    <meta name="hearth-build" content="${build}" />`);
  const serve = webFiles(files);
  // Without Cache-Control, browsers keep a page with Last-Modified for a
  // tenth of its age: an installed app opened days after an update started
  // the old build. Hashed assets are the only files that never change.
  const page = (c: Context<AppEnv>) => {
    c.header('Cache-Control', 'no-cache');
    return c.html(indexHtml);
  };
  // Set after the file is served, on success only.
  const cache = (value: string) =>
    createMiddleware<AppEnv>(async (c, next) => {
      await next();
      if (c.res.ok) {
        c.header('Cache-Control', value);
      }
    });

  app.use('/assets/*', cache('public, max-age=31536000, immutable'), serve);
  // A file of an older build: a page from before an update asks for it.
  // The SPA instead would arrive as a script and fail with a MIME error.
  app.get('/assets/*', (c) => c.text('Not found', 404));
  app.get('/', page);
  app.get('/index.html', page);
  app.use('/*', cache('no-cache'), serve);
  // Client-side routes: every unknown GET path renders the SPA.
  app.get('*', page);
}

/**
 * Serves the files of the web build, read through the server's guard (root
 * `web`, read only): nothing outside it, no link, nothing it denies. Like
 * serveStatic before, a path with `%` or an empty part goes on to the next
 * handler, and so does anything the guard refuses or cannot find.
 *
 * @param files - The server's guard.
 * @returns The middleware.
 */
function webFiles(files: Guard) {
  return createMiddleware<AppEnv>(async (c, next) => {
    if ((c.req.method !== 'GET' && c.req.method !== 'HEAD') || c.req.path.includes('%')) {
      return next();
    }
    const parts = c.req.path.split('/').slice(1);
    const name = parts[parts.length - 1];
    if (!name || parts.some((part) => part === '')) {
      return next();
    }
    let bytes: Buffer;
    try {
      // join refuses `..`, separators and other names that leave the root.
      const file = files.join(WEB_ROOT, ...parts);
      if ((await files.metadata(file)).kind !== 'file') {
        return next();
      }
      bytes = await files.read(file);
    } catch (error) {
      if (error instanceof FsGuardError) {
        return next();
      }
      throw error;
    }
    return c.body(new Uint8Array(bytes), 200, { 'content-type': getMimeType(name) ?? 'application/octet-stream' });
  });
}
