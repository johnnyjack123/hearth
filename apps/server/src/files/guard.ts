import path from 'node:path';
import { FsGuardError, Guard, Perm } from 'fsguard';

/**
 * The server's own file access goes through one fsguard `Guard` that denies
 * everything but these roots:
 *
 * - `data`: the data directory, for the secret and the SQLite file;
 * - `uploads`: `<data>/files`, the bytes of files in chats;
 * - `database`: the folder of a SQLite file outside the data directory;
 * - `web`: the build of the web app, read only.
 *
 * Postgres, better-sqlite3's own `-wal`/`-shm` files and the document
 * converter (its own container) are not file access of this process.
 */

/** Root name of the data directory. */
export const DATA_ROOT = 'data';
/** Root name of the uploads folder in it. */
export const UPLOADS_ROOT = 'uploads';
/** Root name of the folder of a SQLite file outside the data directory. */
export const DATABASE_ROOT = 'database';
/** Root name of the web app's build. */
export const WEB_ROOT = 'web';

/** Never touched in any root: version control, environment files, keys. */
export const DENY: readonly string[] = ['.git', '.env', '.env.*', '*.key', '*.pem', '*.p12', '*.pfx'];

/** Folder of the uploads below the data directory. */
const UPLOADS_DIR = 'files';

/**
 * Creates the guard of the server with the data directory as its first root
 * (created if missing) and, for a SQLite file elsewhere, that file's folder.
 *
 * @param dataDir - The data directory, absolute.
 * @param sqliteFile - The SQLite file, or null for Postgres or an in-memory database.
 * @returns The guard.
 * @throws {FsGuardError} If the data directory does not exist and cannot be created.
 */
export function createServerGuard(dataDir: string, sqliteFile: string | null): Guard {
  const guard = new Guard({ deny: DENY });
  const folder = sqliteFile === null ? null : path.dirname(path.resolve(sqliteFile));
  const inData = folder !== null && samePath(folder, dataDir);
  // Create for the secret and a new database; modify only where SQLite
  // keeps its file. No delete: nothing in the data directory is removed.
  guard.addRoot(dataDir, inData ? [Perm.READ, Perm.CREATE, Perm.MODIFY] : [Perm.READ, Perm.CREATE], {
    name: DATA_ROOT,
    create: true,
  });
  if (folder !== null && !inData) {
    guard.addRoot(folder, [Perm.READ, Perm.CREATE, Perm.MODIFY], { name: DATABASE_ROOT, create: true });
  }
  return guard;
}

/**
 * Whether two absolute paths name the same folder, without letter case
 * where the file system ignores it.
 *
 * @param a - A path.
 * @param b - Another path.
 * @returns Whether they are equal.
 */
function samePath(a: string, b: string): boolean {
  const insensitive = process.platform === 'win32' || process.platform === 'darwin';
  return insensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Registers `<dataDir>/files` for the uploads, creating it if missing. A data
 * directory the server cannot write must not keep it from starting (2.11.:
 * Docker had created the bind mount as root, and with Postgres nothing had
 * written there before); uploads then say why instead.
 *
 * @param guard - The server's guard.
 * @param dataDir - The data directory.
 * @returns The folder, or null if it cannot be created.
 */
export function addUploadsRoot(guard: Guard, dataDir: string): string | null {
  const dir = path.join(dataDir, UPLOADS_DIR);
  if (guard.listRoots().some((root) => root.name === UPLOADS_ROOT)) {
    return dir;
  }
  try {
    // Delete because a chat's deletion removes its files and uploads no
    // message took are swept; files are never changed once written.
    guard.addRoot(dir, [Perm.READ, Perm.CREATE, Perm.DELETE], { name: UPLOADS_ROOT, create: true });
  } catch (error) {
    console.warn(`[files] ${dir} cannot be created, uploads will fail: ${(error as Error).message}`);
    return null;
  }
  // An existing file of that name would have become a root for just itself.
  if (isFileRoot(guard, UPLOADS_ROOT)) {
    guard.removeRoot(UPLOADS_ROOT);
    console.warn(`[files] ${dir} is a file, not a folder; uploads will fail`);
    return null;
  }
  return dir;
}

/**
 * Registers the web app's build, read only, if it holds an `index.html`.
 *
 * @param guard - The server's guard.
 * @param dir - The build folder.
 * @returns Whether it is registered.
 */
export function addWebRoot(guard: Guard, dir: string): boolean {
  try {
    guard.addRoot(dir, 'read-only', { name: WEB_ROOT });
  } catch (error) {
    if (error instanceof FsGuardError) {
      return false;
    }
    throw error;
  }
  let ready = false;
  try {
    ready = !isFileRoot(guard, WEB_ROOT) && guard.metadataSync(path.join(dir, 'index.html')).kind === 'file';
  } catch (error) {
    if (!(error instanceof FsGuardError)) {
      throw error;
    }
  }
  if (!ready) {
    guard.removeRoot(WEB_ROOT);
  }
  return ready;
}

/**
 * Whether a root covers a single file (a path that exists as a file is
 * registered as such) rather than a folder.
 *
 * @param guard - The server's guard.
 * @param name - The root's name.
 * @returns Whether it is a file root.
 */
function isFileRoot(guard: Guard, name: string): boolean {
  return guard.listRoots().some((root) => root.name === name && root.isFile);
}
