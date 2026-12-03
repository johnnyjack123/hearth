import { createHash, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createMiddleware } from 'hono/factory';
import { CLIENT_IP_HEADER } from '../auth.ts';
import { rateKey } from '../http/client-ip.ts';
import type { AppDeps, AppEnv } from '../http/context.ts';
import { RateLimiter } from '../http/rate-limit.ts';
import { countUsers, getServerSettings } from '../services/settings.ts';

/** Header with the setup code when the first account signs up. */
export const SETUP_CODE_HEADER = 'x-hearth-setup-code';

/** Sign-up and sign-in forms are small; nothing else of Better Auth takes more. */
const MAX_AUTH_BODY = 64 * 1024;

/**
 * Wrong passwords per account, from any address, before its sign-in pauses
 * (security review 1.12., finding 31: the limit per address alone let a
 * guesser with many addresses go on). The pause ends at the latest 15
 * minutes after the first wrong one, and addresses the account signed in
 * from before are let through, so a guesser cannot keep the owner out.
 */
const MAX_SIGN_IN_FAILURES = 10;
const SIGN_IN_PAUSE_MS = 15 * 60_000;
/** Addresses remembered per account. */
const MAX_KNOWN_ADDRESSES = 20;

/**
 * The account a sign-in names, as Better Auth compares it.
 *
 * @param request - The sign-in request; read from a copy.
 * @returns The e-mail address in lower case, or null without one.
 */
async function signInEmail(request: Request): Promise<string | null> {
  const type = request.headers.get('content-type')?.toLowerCase() ?? '';
  let email: unknown;
  try {
    // Better Auth takes forms too: read as JSON only, the account pause
    // was skipped with a form body (second review 3.12., finding 5).
    if (type.includes('application/x-www-form-urlencoded') || type.includes('multipart/form-data')) {
      email = (await request.clone().formData()).get('email');
    } else {
      email = ((await request.clone().json()) as { email?: unknown } | null)?.email;
    }
  } catch {
    return null;
  }
  return typeof email === 'string' ? email.trim().toLowerCase() : null;
}

function digest(code: string): Buffer {
  return createHash('sha256').update(code.toUpperCase().replace(/[\s-]/g, '')).digest();
}

/**
 * Compares a setup code as typed with the server's, ignoring case, dashes
 * and spaces, in constant time.
 *
 * @param given - Code from the request.
 * @param expected - The server's code.
 * @returns True if they match.
 */
export function sameSetupCode(given: string | undefined, expected: string): boolean {
  return given !== undefined && timingSafeEqual(digest(given), digest(expected));
}

/**
 * Better Auth sees the client address only in a header it is told to read.
 * The header is set here from the address the server determined; whatever
 * a client sent under that name is dropped.
 *
 * @param request - The incoming request.
 * @param ip - The client's address, or null if unknown.
 * @returns The request to hand to Better Auth.
 */
function withClientIp(request: Request, ip: string | null): Request {
  const headers = new Headers(request.headers);
  headers.delete(CLIENT_IP_HEADER);
  if (ip) {
    headers.set(CLIENT_IP_HEADER, ip);
  }
  return new Request(request, { headers });
}

/**
 * Better Auth under `/api/auth`, with the checks it does not do itself:
 * a body limit, the setup code of the first account, and closed
 * registration rejected before Better Auth looks up the address (which
 * would reveal whether an account exists) or hashes a password.
 *
 * @param deps - Application dependencies.
 * @returns Router to mount under `/api/auth`.
 */
export function authRoutes(deps: AppDeps) {
  const { db } = deps.database;
  // Wrong setup codes per address; the code has 40 bits, this only keeps
  // the log quiet.
  const wrongCodes = new RateLimiter(10, 10 * 60_000);
  // Counted by account whether it exists or not, so a pause reveals nothing.
  const wrongPasswords = new RateLimiter(MAX_SIGN_IN_FAILURES, SIGN_IN_PAUSE_MS);
  const knownAddresses = new Map<string, string[]>();

  const signInGuard = createMiddleware<AppEnv>(async (c, next) => {
    const email = await signInEmail(c.req.raw);
    if (email === null) {
      // No account the pause could count against: Better Auth must not
      // read one in a form this guard cannot.
      return c.json({ code: 'INVALID_REQUEST', message: 'Sign in with an e-mail address in a JSON or form body' }, 400);
    }
    const address = rateKey(c.get('clientIp'));
    if (wrongPasswords.wait(email) > 0 && !knownAddresses.get(email)?.includes(address)) {
      return c.json(
        { code: 'ACCOUNT_SIGN_IN_PAUSED', message: 'Too many wrong passwords for this account; try again in 15 minutes' },
        429,
      );
    }
    await next();
    if (c.res.status === 401) {
      wrongPasswords.take(email);
    } else if (c.res.ok) {
      const known = (knownAddresses.get(email) ?? []).filter((entry) => entry !== address);
      known.push(address);
      knownAddresses.delete(email);
      knownAddresses.set(email, known.slice(-MAX_KNOWN_ADDRESSES));
      // Bounded like the limiter: the oldest accounts go first.
      for (const key of knownAddresses.keys()) {
        if (knownAddresses.size <= 10_000) {
          break;
        }
        knownAddresses.delete(key);
      }
    }
  });

  const signUpGuard = createMiddleware<AppEnv>(async (c, next) => {
    if ((await countUsers(db)) === 0) {
      const expected = deps.config.setupCode;
      if (expected && !sameSetupCode(c.req.header(SETUP_CODE_HEADER), expected)) {
        if (wrongCodes.take(rateKey(c.get('clientIp'))) > 0) {
          return c.json({ code: 'TOO_MANY_REQUESTS', message: 'Too many attempts; try again later' }, 429);
        }
        return c.json({ code: 'SETUP_CODE_INVALID', message: 'The first account needs the setup code from the server log' }, 403);
      }
    } else if ((await getServerSettings(db)).registration === 'closed') {
      return c.json({ code: 'REGISTRATION_CLOSED', message: 'Registration is closed' }, 403);
    }
    await next();
  });

  return new Hono<AppEnv>()
    .use(
      bodyLimit({
        maxSize: MAX_AUTH_BODY,
        onError: (c) => c.json({ code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' }, 413),
      }),
    )
    .post('/sign-up/email', signUpGuard)
    .post('/sign-in/email', signInGuard)
    // Uploaded files stay in the browser's cache for a day: after signing
    // out, the next person on the browser must not open them from there
    // (security review 1.12., finding 52).
    .post('/sign-out', async (c, next) => {
      await next();
      c.res = new Response(c.res.body, c.res);
      c.res.headers.set('Clear-Site-Data', '"cache"');
    })
    .on(['GET', 'POST'], '/*', (c) => deps.auth.handler(withClientIp(c.req.raw, c.get('clientIp'))));
}
