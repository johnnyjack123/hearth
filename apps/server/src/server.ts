import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { createAuth, migrateAuth } from './auth.ts';
import { loadConfig, type ServerConfig } from './config.ts';
import { createSecretBox } from './crypto.ts';
import { createDatabase, parseDatabaseUrl } from './db/index.ts';
import { migrateToLatest } from './db/migrations.ts';
import { LiveEvents } from './events.ts';
import type { AppDeps } from './http/context.ts';
import { createLlmGateway } from './llm.ts';
import { PricingCatalog } from './pricing.ts';
import { forDevice, listAppTemplates } from './services/app-templates.ts';
import { saveDeviceApps, saveDeviceProjects, saveDeviceVersion } from './services/devices.ts';
import { countUsers } from './services/settings.ts';
import { refreshWorkspace } from './services/workspace.ts';
import { DeviceHub } from './tunnel/hub.ts';
import { attachTunnel } from './tunnel/socket.ts';

/**
 * Options of {@link startServer}. The server itself starts without any; the
 * browser E2E uses them to reach its local test page.
 */
export interface StartServerOptions {
  /** See `AppDeps.webFetch`. */
  webFetch?: AppDeps['webFetch'];
  /** See `AppDeps.helpers`. */
  helpers?: AppDeps['helpers'];
}

/**
 * The device hub with what it keeps in the database: reported projects and
 * apps stay visible while a device is offline, and a project's workspace
 * state reaches its chats. Tests build theirs here too, so nothing is wired
 * only in production.
 *
 * @param db - Open database.
 * @param events - Live events of the app, to tell pages about refreshed chats.
 * @returns The hub.
 */
export function createDeviceHub(db: AppDeps['database']['db'], events: LiveEvents): DeviceHub {
  return new DeviceHub({
    projects: (deviceId, projects) => saveDeviceProjects(db, deviceId, projects),
    apps: (deviceId, report) => saveDeviceApps(db, deviceId, report),
    version: (deviceId, harness) => saveDeviceVersion(db, deviceId, harness),
    templates: async (userId) => (await listAppTemplates(db, userId)).map(forDevice),
    workspace: async (deviceId, project, state) => {
      for (const chat of await refreshWorkspace(db, deviceId, project, state)) {
        events.chat(chat.userId, chat.conversationId, 'changed');
      }
    },
  });
}

/**
 * What the log should say at startup about access from outside: the setup
 * code while there is no account, and settings that do not fit a server
 * behind HTTPS.
 *
 * @param config - Server configuration.
 * @param users - Accounts so far.
 * @returns Lines for the log.
 */
export function startupNotes(config: ServerConfig, users: number): string[] {
  const notes: string[] = [];
  if (users === 0 && config.setupCode) {
    notes.push(`No account yet. The first account (it becomes admin) needs this setup code on the sign-up page: ${config.setupCode}`);
  }
  if (config.publicUrl.startsWith('https://') && !config.trustedProxies?.any) {
    notes.push(
      'PUBLIC_URL is https, but TRUSTED_PROXIES is empty: behind a reverse proxy every visitor shares its address, ' +
        'so sign-in limits count everyone together. Set TRUSTED_PROXIES to the exact address of the proxy (e.g. 172.18.0.2), not its network; ' +
        'see "Im Internet" in docs/deploy.md.',
    );
  }
  // Every address in such a range may claim any client address: sign-in
  // limits and the origin shown for pairings would be its choice (security
  // review 1.12., finding 38).
  const wide = config.trustedProxies?.wide ?? [];
  if (wide.length > 0) {
    notes.push(
      `TRUSTED_PROXIES has wide ranges (${wide.join(', ')}): anything there, e.g. every container on the Docker host, ` +
        'can claim any client address. Give the address of the proxy itself, fixed in its compose file (docs/deploy.md).',
    );
  }
  return notes;
}

/**
 * Loads the configuration from the environment, migrates the database and
 * serves the app until SIGINT or SIGTERM.
 *
 * @param options - See {@link StartServerOptions}.
 * @returns The HTTP server, once it listens.
 */
export async function startServer(options: StartServerOptions = {}): Promise<ReturnType<typeof serve>> {
  const config = loadConfig();
  const database = createDatabase(config.databaseUrl, config.files);
  await migrateAuth(config, database);
  await migrateToLatest(database.db);
  const auth = createAuth(config, database);
  const events = new LiveEvents();
  const hub = createDeviceHub(database.db, events);
  const pricing = new PricingCatalog();
  void pricing.refresh();

  const app = createApp(
    {
      config,
      database,
      auth,
      secretBox: createSecretBox(config.secret),
      llm: createLlmGateway(),
      hub,
      pricing,
      events,
      ...(options.webFetch ? { webFetch: options.webFetch } : {}),
      ...(options.helpers ? { helpers: options.helpers } : {}),
    },
    { logRequests: true },
  );

  const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
    const target = parseDatabaseUrl(config.databaseUrl);
    console.log(`[server] listening on http://${info.address}:${info.port} (public URL ${config.publicUrl})`);
    console.log(`[server] database: ${target.kind}${target.kind === 'sqlite' ? ` (${target.file})` : ''}`);
    console.log(`[server] web app: ${config.webDist ?? 'not served (API only)'}`);
  });
  for (const line of startupNotes(config, await countUsers(database.db))) {
    console.log(`[server] ${line}`);
  }
  attachTunnel(server, database.db, hub);

  const shutdown = (signal: string) => {
    console.log(`[server] ${signal} received, shutting down`);
    server.close(() => {
      void database.close().finally(() => process.exit(0));
    });
    // Streaming responses can keep connections open; do not wait forever.
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  return server;
}
