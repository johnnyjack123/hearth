// Server for the browser E2E (apps/web/e2e/run-e2e.mjs): the real server,
// except that web fetch may also reach the mock LLM's test page on
// 127.0.0.1:8091, and helper models (Jev, embeddings) of users with an
// OpenRouter key go there too. Every other non-public address stays blocked.
import { createServer, type Server } from 'node:http';
import { sql } from 'kysely';
import { loadConfig } from '../src/config.ts';
import { createDatabase } from '../src/db/index.ts';
import { startServer } from '../src/server.ts';
import { isPublicAddress } from '../src/webfetch/address.ts';

const MOCK_PORT = 8091;
/**
 * `POST /drop` here breaks every connection to the server, as a phone does
 * with an app in the background. `POST /skill-template` makes the
 * `math-flow` skills look changed by their user while the template moved
 * on, as after an update of Hearth.
 */
const CONTROL_PORT = 8093;

startServer({
  webFetch: {
    isAllowedAddress: (ip) => ip === '127.0.0.1' || isPublicAddress(ip),
    ports: [80, 443, MOCK_PORT],
  },
  // Jev and embeddings of users with an OpenRouter key go to the mock as well.
  helpers: { apiUrl: `http://127.0.0.1:${MOCK_PORT}/api/v1` },
})
  .then((server) => {
    createServer((request, response) => {
      if (request.method === 'POST' && request.url === '/drop') {
        // Replies go on on the server; only the pages lose them.
        (server as Server).closeAllConnections();
        response.end('dropped');
        return;
      }
      if (request.method === 'POST' && request.url === '/skill-template') {
        const config = loadConfig();
        const { db } = createDatabase(config.databaseUrl, config.files);
        db.updateTable('skill')
          .set({ templateHash: 'e2e-older', instructions: sql<string>`instructions || ${'\n\nMeine Ergänzung.'}` })
          .where('template', '=', 'math-flow')
          .execute()
          .then(
            () => db.destroy().then(() => response.end('changed')),
            (error: unknown) => response.writeHead(500).end(String(error)),
          );
        return;
      }
      response.writeHead(404).end();
    }).listen(CONTROL_PORT, '127.0.0.1');
  })
  .catch((error: unknown) => {
    console.error('[server] failed to start', error);
    process.exit(1);
  });
