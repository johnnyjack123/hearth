import { createHash, createHmac, randomBytes, randomInt } from 'node:crypto';
import {
  type AppsReport,
  appsReportSchema,
  DEFAULT_IDLE_MINUTES,
  type DeviceSummary,
  type PairingInfo,
  type PairingPoll,
  type PairingStart,
  type RemoteProject,
  type UpdateDeviceInput,
} from '@hearth/shared';
import type { Kysely, Selectable } from 'kysely';
import { v7 as uuidv7 } from 'uuid';
import type { SecretBox } from '../crypto.ts';
import type { DB, DeviceTable, UserTable } from '../db/schema.ts';
import { rateKey } from '../http/client-ip.ts';
import { HttpError, notFound } from '../http/errors.ts';

/** A device row as read from the database. */
export type DeviceRow = Selectable<DeviceTable>;

/** The account a device acts for. */
export type DeviceOwner = Pick<Selectable<UserTable>, 'id' | 'email' | 'name' | 'role'>;

/** How long a pairing waits for the user's confirmation. */
export const PAIRING_TTL_MS = 10 * 60_000;

/** Seconds a device waits between polls; the server is usually local. */
export const POLL_INTERVAL_S = 2;

/**
 * Open pairings at once, and per address (an IPv6 /64). Pairing starts are
 * unauthenticated: with 50 for everyone, ten addresses kept them all and
 * nobody could pair a computer (security review 1.12., finding 36). Now an
 * address keeps its two newest, and a full server lets the oldest go.
 */
const MAX_PENDING = 200;
const MAX_PENDING_PER_ADDRESS = 2;

/**
 * Devices per account. Each connected one holds memory in the hub, so an
 * account must not be able to add them without end (security review
 * 1.12., finding 27).
 */
export const MAX_DEVICES = 20;

/** `lastUsedAt` is written at most this often per device. */
const TOUCH_INTERVAL_MS = 60_000;

// Without 0/O and 1/I, so a code read off a screen cannot be mistyped.
const USER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const USER_CODE_LENGTH = 8;

/**
 * Hashes a token or device code for storage. Both are 256-bit random values,
 * so a fast hash suffices; a database leak does not reveal usable tokens.
 *
 * @param secret - Token or device code.
 * @returns Hex-encoded SHA-256.
 */
export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

function randomToken(prefix: string): string {
  return `${prefix}${randomBytes(32).toString('base64url')}`;
}

function newUserCode(): string {
  let code = '';
  for (let i = 0; i < USER_CODE_LENGTH; i += 1) {
    code += USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)];
  }
  return code;
}

/**
 * Formats a stored user code for display.
 *
 * @param code - Code without separator.
 * @returns The code as `ABCD-EFGH`.
 */
export function formatUserCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/**
 * Normalizes a user code as typed by a person: case, dash and spaces do not
 * matter.
 *
 * @param input - Code as entered.
 * @returns The stored form, or null if it cannot be a valid code.
 */
export function normalizeUserCode(input: string): string | null {
  const code = input.toUpperCase().replace(/[\s-]/g, '');
  const valid = code.length === USER_CODE_LENGTH && [...code].every((c) => USER_CODE_ALPHABET.includes(c));
  return valid ? code : null;
}

/**
 * A stored apps report, or null if there is none or it no longer fits the
 * schema (written by an older server).
 *
 * @param json - The `apps` column.
 * @returns The report.
 */
function storedApps(json: string | null): AppsReport | null {
  if (json === null) {
    return null;
  }
  try {
    return appsReportSchema.parse(JSON.parse(json));
  } catch {
    return null;
  }
}

// Online state lives in the tunnel hub; routes that know it fill it in.
function toSummary(row: DeviceRow): DeviceSummary {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    online: false,
    projects: [],
    vm: null,
    activity: null,
    idleMinutes: row.idleMinutes ?? DEFAULT_IDLE_MINUTES,
    jevReview: row.jevReview !== 0,
    apps: storedApps(row.apps),
    harnessVersion: row.harnessVersion,
  };
}

/**
 * Keeps the version of hearth a device reported, for the hint when it or
 * the server is older.
 *
 * @param db - Open database.
 * @param deviceId - The device.
 * @param version - Its hearth version.
 */
export async function saveDeviceVersion(db: Kysely<DB>, deviceId: string, version: string): Promise<void> {
  await db.updateTable('device').set({ harnessVersion: version }).where('id', '=', deviceId).execute();
}

/**
 * Keeps a device's apps report for while it is offline.
 *
 * @param db - Open database.
 * @param deviceId - The device.
 * @param report - Its report now.
 */
export async function saveDeviceApps(db: Kysely<DB>, deviceId: string, report: AppsReport): Promise<void> {
  await db.updateTable('device').set({ apps: JSON.stringify(report) }).where('id', '=', deviceId).execute();
}

/**
 * Replaces the projects a device offers.
 *
 * @param db - Open database.
 * @param deviceId - The device.
 * @param projects - Its projects now.
 */
export async function saveDeviceProjects(db: Kysely<DB>, deviceId: string, projects: RemoteProject[]): Promise<void> {
  const now = Date.now();
  await db.transaction().execute(async (trx) => {
    await trx.deleteFrom('deviceProject').where('deviceId', '=', deviceId).execute();
    if (projects.length > 0) {
      await trx
        .insertInto('deviceProject')
        .values(projects.map((project) => ({ deviceId, name: project.name, harnesses: JSON.stringify(project.harnesses), updatedAt: now })))
        .execute();
    }
  });
}

/**
 * The projects devices offer, by device id.
 *
 * @param db - Open database.
 * @param deviceIds - Devices to look up.
 * @returns Projects per device; devices without any are missing.
 */
export async function loadDeviceProjects(db: Kysely<DB>, deviceIds: string[]): Promise<Map<string, RemoteProject[]>> {
  const result = new Map<string, RemoteProject[]>();
  if (deviceIds.length === 0) {
    return result;
  }
  const rows = await db
    .selectFrom('deviceProject')
    .selectAll()
    .where('deviceId', 'in', deviceIds)
    .orderBy('name', 'asc')
    .execute();
  for (const row of rows) {
    const list = result.get(row.deviceId) ?? [];
    list.push({ name: row.name, harnesses: JSON.parse(row.harnesses) as string[] });
    result.set(row.deviceId, list);
  }
  return result;
}

/**
 * Starts a pairing for a device that wants to act for an account.
 *
 * @param db - Open database.
 * @param publicUrl - Origin of the web app, for the confirmation link.
 * @param name - Name the device reports.
 * @param requestIp - Address the request came from, shown when confirming.
 * @returns Codes and timing for the device.
 *   Older open pairings of the same address, or the oldest of all when too
 *   many are open, end.
 */
export async function startPairing(db: Kysely<DB>, publicUrl: string, name: string, requestIp: string | null = null): Promise<PairingStart> {
  const now = Date.now();
  // Finished or expired pairings are only kept briefly for the final poll.
  await db.deleteFrom('devicePairing').where('expiresAt', '<', now - PAIRING_TTL_MS).execute();
  const open = await db
    .selectFrom('devicePairing')
    .select(['id', 'requestIp'])
    .where('status', '=', 'pending')
    .where('expiresAt', '>', now)
    .orderBy('createdAt', 'desc')
    .orderBy('id', 'desc')
    .execute();
  // Newest first: what stays are the address's newest and, overall, the
  // newest, leaving room for this one.
  const address = requestIp ? rateKey(requestIp) : null;
  const dropped = address ? open.filter((row) => row.requestIp && rateKey(row.requestIp) === address).slice(MAX_PENDING_PER_ADDRESS - 1) : [];
  const kept = open.filter((row) => !dropped.includes(row));
  dropped.push(...kept.slice(MAX_PENDING - 1));
  if (dropped.length > 0) {
    await db
      .deleteFrom('devicePairing')
      .where(
        'id',
        'in',
        dropped.map((row) => row.id),
      )
      .where('status', '=', 'pending')
      .execute();
  }

  const deviceCode = randomToken('');
  const userCode = newUserCode();
  await db
    .insertInto('devicePairing')
    .values({
      id: uuidv7(),
      deviceCodeHash: hashSecret(deviceCode),
      userCode,
      name,
      status: 'pending',
      userId: null,
      deviceId: null,
      encryptedToken: null,
      createdAt: now,
      expiresAt: now + PAIRING_TTL_MS,
      requestIp,
    })
    .execute();
  const verificationUri = `${publicUrl}/device`;
  return {
    deviceCode,
    userCode: formatUserCode(userCode),
    verificationUri,
    verificationUriComplete: `${verificationUri}?code=${formatUserCode(userCode)}`,
    expiresIn: PAIRING_TTL_MS / 1000,
    interval: POLL_INTERVAL_S,
  };
}

/**
 * Answers a device's poll. The token of an approved pairing is handed out
 * once and then deleted from the pairing.
 *
 * @param db - Open database.
 * @param box - Encryption that holds the token until pickup.
 * @param deviceCode - The device's secret.
 * @returns The pairing state, with the token on success.
 */
export async function pollPairing(db: Kysely<DB>, box: SecretBox, deviceCode: string): Promise<PairingPoll> {
  const row = await db
    .selectFrom('devicePairing')
    .selectAll()
    .where('deviceCodeHash', '=', hashSecret(deviceCode))
    .executeTakeFirst();
  // Unknown codes look like expired ones, so guessing reveals nothing.
  if (!row) {
    return { status: 'expired' };
  }
  if (row.status === 'denied') {
    return { status: 'denied' };
  }
  if (row.status === 'pending') {
    return row.expiresAt > Date.now() ? { status: 'pending' } : { status: 'expired' };
  }
  if (!row.encryptedToken || !row.deviceId) {
    return { status: 'expired' };
  }
  // Clearing the token is the claim: of two concurrent polls only one wins.
  const claimed = await db
    .updateTable('devicePairing')
    .set({ encryptedToken: null })
    .where('id', '=', row.id)
    .where('encryptedToken', '=', row.encryptedToken)
    .executeTakeFirst();
  if (Number(claimed.numUpdatedRows) !== 1) {
    return { status: 'expired' };
  }
  const token = box.decrypt(row.encryptedToken, `pairing:${row.id}`);
  return { status: 'approved', deviceId: row.deviceId, token };
}

async function findPairing(db: Kysely<DB>, userCode: string) {
  const code = normalizeUserCode(userCode);
  const row = code
    ? await db.selectFrom('devicePairing').selectAll().where('userCode', '=', code).executeTakeFirst()
    : undefined;
  if (!row) {
    throw notFound('Pairing');
  }
  return row;
}

/**
 * Describes a pairing for the confirmation page.
 *
 * @param db - Open database.
 * @param userCode - Code as entered by the user.
 * @param viewerIp - Address of the browser asking, to compare with where the pairing came from.
 * @returns The pairing.
 * @throws {HttpError} 404 if there is no such pairing.
 */
export async function pairingInfo(db: Kysely<DB>, userCode: string, viewerIp: string | null = null): Promise<PairingInfo> {
  const row = await findPairing(db, userCode);
  const expired = row.status === 'pending' && row.expiresAt <= Date.now();
  return {
    userCode: formatUserCode(row.userCode),
    name: row.name,
    status: expired ? 'expired' : row.status,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    ip: row.requestIp,
    sameAddress: row.requestIp !== null && viewerIp !== null ? row.requestIp === viewerIp : null,
  };
}

/**
 * Approves or denies a pairing. Approval creates the device and its token.
 *
 * @param db - Open database.
 * @param box - Encryption that holds the token until the device picks it up.
 * @param userId - Account that decides and, on approval, owns the device.
 * @param userCode - Code as entered by the user.
 * @param approve - Whether to approve.
 * @throws {HttpError} 404 if there is no such pairing, 400 if it is no longer pending,
 *   409 if the account has {@link MAX_DEVICES} devices already.
 */
export async function decidePairing(
  db: Kysely<DB>,
  box: SecretBox,
  userId: string,
  userCode: string,
  approve: boolean,
): Promise<void> {
  const row = await findPairing(db, userCode);
  if (row.status !== 'pending' || row.expiresAt <= Date.now()) {
    throw new HttpError(400, 'validation', 'Pairing is no longer pending');
  }
  if (!approve) {
    await db
      .updateTable('devicePairing')
      .set({ status: 'denied', userId })
      .where('id', '=', row.id)
      .where('status', '=', 'pending')
      .execute();
    return;
  }
  const owned = await db
    .selectFrom('device')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('userId', '=', userId)
    .executeTakeFirstOrThrow();
  if (Number(owned.count) >= MAX_DEVICES) {
    throw new HttpError(409, 'too_many_devices', `At most ${MAX_DEVICES} devices per account`);
  }
  const token = randomToken('hd_');
  const deviceId = uuidv7();
  await db.transaction().execute(async (trx) => {
    const updated = await trx
      .updateTable('devicePairing')
      .set({ status: 'approved', userId, deviceId, encryptedToken: box.encrypt(token, `pairing:${row.id}`) })
      .where('id', '=', row.id)
      .where('status', '=', 'pending')
      .executeTakeFirst();
    if (Number(updated.numUpdatedRows) !== 1) {
      throw new HttpError(400, 'validation', 'Pairing is no longer pending');
    }
    await trx
      .insertInto('device')
      .values({
        id: deviceId,
        userId,
        name: row.name,
        tokenHash: hashSecret(token),
        createdAt: Date.now(),
        lastUsedAt: null,
        idleMinutes: null,
        apps: null,
      })
      .execute();
  });
}

/**
 * Lists a user's devices, newest first.
 *
 * @param db - Open database.
 * @param userId - Owner.
 * @returns The devices.
 */
export async function listDevices(db: Kysely<DB>, userId: string): Promise<DeviceSummary[]> {
  const rows = await db
    .selectFrom('device')
    .selectAll()
    .where('userId', '=', userId)
    .orderBy('createdAt', 'desc')
    .execute();
  return rows.map(toSummary);
}

/**
 * Finds one of a user's devices.
 *
 * @param db - Open database.
 * @param userId - Expected owner.
 * @param id - Device id.
 * @returns The device, or undefined if missing or owned by someone else.
 */
export async function findDevice(db: Kysely<DB>, userId: string, id: string): Promise<DeviceRow | undefined> {
  return db.selectFrom('device').selectAll().where('id', '=', id).where('userId', '=', userId).executeTakeFirst();
}

/**
 * Changes a device's settings.
 *
 * @param db - Open database.
 * @param userId - Expected owner.
 * @param id - Device id.
 * @param input - The new settings.
 * @returns The updated device.
 * @throws {HttpError} 404 if the device does not exist or belongs to someone else.
 */
export async function updateDevice(db: Kysely<DB>, userId: string, id: string, input: UpdateDeviceInput): Promise<DeviceRow> {
  const result = await db
    .updateTable('device')
    .set({
      ...(input.idleMinutes !== undefined ? { idleMinutes: input.idleMinutes } : {}),
      ...(input.jevReview !== undefined ? { jevReview: input.jevReview ? 1 : 0 } : {}),
    })
    .where('id', '=', id)
    .where('userId', '=', userId)
    .executeTakeFirst();
  const row = Number(result.numUpdatedRows) === 1 ? await findDevice(db, userId, id) : undefined;
  if (!row) {
    throw notFound('Device');
  }
  return row;
}

/**
 * Removes a device; its token stops working immediately.
 *
 * @param db - Open database.
 * @param userId - Expected owner.
 * @param id - Device id.
 * @throws {HttpError} 404 if the device does not exist or belongs to someone else.
 */
export async function deleteDevice(db: Kysely<DB>, userId: string, id: string): Promise<void> {
  const result = await db.deleteFrom('device').where('id', '=', id).where('userId', '=', userId).executeTakeFirst();
  if (Number(result.numDeletedRows) !== 1) {
    throw notFound('Device');
  }
}

/** Prefix of the signed text of a device proof (see `proveDevice`). */
export const DEVICE_PROOF_CONTEXT = 'hearth-device-proof';

/** What `proveDevice` answers. */
export interface DeviceProof {
  /** The addresses (origins) this server answers under. */
  origins: string[];
  /** HMAC-SHA-256 (hex) over context, nonce and origins, keyed with the stored token hash. */
  signature: string;
}

/**
 * Proves that this server holds a device, without the device's token
 * travelling: the device names it by SHA-256 of the stored token hash and
 * checks the answer, an HMAC-SHA-256 keyed with that hash. Only a server that
 * stores the hash can answer, and the answer gives nobody a way to sign in.
 *
 * The signature covers the server's own addresses: a server that only relays
 * the challenge to this one (a phishing address for `hearth login`) gets an
 * answer naming this server's addresses, which the device compares with the
 * address it dialled (client review of 10.11., finding 3). Answers without
 * them, as before 0.2.2, no longer exist, so older clients pair anew.
 *
 * @param db - Open database.
 * @param lookup - SHA-256 (hex) of the device's stored token hash.
 * @param nonce - The device's challenge.
 * @param origins - The server's addresses (`PUBLIC_URL` and `TRUSTED_ORIGINS`).
 * @returns The proof, or null for no such device or a banned owner.
 */
export async function proveDevice(db: Kysely<DB>, lookup: string, nonce: string, origins: string[]): Promise<DeviceProof | null> {
  // Devices are few on a self-hosted server; the lookup is not stored.
  const devices = await db
    .selectFrom('device')
    .innerJoin('user', 'user.id', 'device.userId')
    .select(['device.tokenHash', 'user.banned', 'user.banExpires'])
    .execute();
  const device = devices.find((row) => hashSecret(row.tokenHash) === lookup);
  if (!device || isBanned(device.banned, device.banExpires)) {
    return null;
  }
  const signature = createHmac('sha256', device.tokenHash)
    .update([DEVICE_PROOF_CONTEXT, nonce, ...origins].join('\n'))
    .digest('hex');
  return { origins, signature };
}

/**
 * Whether an account is banned right now. The admin plugin keeps a ban with
 * an end date after it ended; only Better Auth's own sign-in lifts it.
 *
 * @param banned - The `banned` column (boolean, or 0/1 on SQLite).
 * @param expires - The `banExpires` column.
 * @param now - Current time.
 * @returns True while the ban holds.
 */
export function isBanned(banned: boolean | number | null, expires: Date | string | number | null, now = Date.now()): boolean {
  if (!banned) {
    return false;
  }
  if (expires === null) {
    return true;
  }
  const end = expires instanceof Date ? expires.getTime() : typeof expires === 'number' ? expires : Date.parse(expires);
  // An end that cannot be read keeps the ban, rather than lifting it.
  return Number.isNaN(end) || end > now;
}

/**
 * Resolves a device token and records the use. Devices of banned accounts
 * count as unknown: a ban signs the account out, and its computers with it.
 *
 * @param db - Open database.
 * @param token - Token from the `Authorization` header.
 * @returns The device and its owner, or undefined for an unknown token.
 */
export async function authenticateDevice(
  db: Kysely<DB>,
  token: string,
): Promise<{ device: DeviceRow; owner: DeviceOwner } | undefined> {
  const found = await db
    .selectFrom('device')
    .innerJoin('user', 'user.id', 'device.userId')
    .selectAll('device')
    .select(['user.email as ownerEmail', 'user.name as ownerName', 'user.role as ownerRole', 'user.banned as ownerBanned', 'user.banExpires as ownerBanExpires'])
    .where('device.tokenHash', '=', hashSecret(token))
    .executeTakeFirst();
  if (!found) {
    return undefined;
  }
  const { ownerEmail, ownerName, ownerRole, ownerBanned, ownerBanExpires, ...device } = found;
  if (isBanned(ownerBanned, ownerBanExpires)) {
    return undefined;
  }
  const now = Date.now();
  if (device.lastUsedAt === null || now - device.lastUsedAt > TOUCH_INTERVAL_MS) {
    await db.updateTable('device').set({ lastUsedAt: now }).where('id', '=', device.id).execute();
    device.lastUsedAt = now;
  }
  return {
    device,
    owner: { id: device.userId, email: ownerEmail, name: ownerName, role: ownerRole },
  };
}

/**
 * The public view of a device.
 *
 * @param row - Device row.
 * @returns The summary.
 */
export function deviceSummary(row: DeviceRow): DeviceSummary {
  return toSummary(row);
}
