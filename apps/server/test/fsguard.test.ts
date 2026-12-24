import { mkdirSync, mkdtempSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FsGuardError } from 'fsguard';
import { assertConfined } from 'fsguard/testing';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { createDatabase } from '../src/db/index.ts';
import { addUploadsRoot, createServerGuard } from '../src/files/guard.ts';
import { createTestServer } from './helpers.ts';

const SECRET = 'a-secret-that-is-long-enough-for-the-server-0123456789';

/**
 * A data directory and a web build in a fresh temp folder, next to a file
 * the server must never reach, with the configuration loaded on them.
 */
function setup() {
  const base = mkdtempSync(path.join(tmpdir(), 'hearth-guard-'));
  const dataDir = path.join(base, 'data');
  const web = path.join(base, 'web');
  mkdirSync(path.join(web, 'assets'), { recursive: true });
  writeFileSync(path.join(web, 'index.html'), '<!doctype html><html><head></head><body></body></html>');
  writeFileSync(path.join(base, 'outside.txt'), 'private');
  const config = loadConfig({ DATA_DIR: dataDir, WEB_DIST: web, HEARTH_SECRET: SECRET });
  addUploadsRoot(config.files, dataDir);
  return { base, dataDir, web, files: config.files };
}

/** The fsguard code an action fails with, or undefined if it succeeds. */
function codeOf(action: () => unknown): string | undefined {
  try {
    action();
  } catch (error) {
    if (error instanceof FsGuardError) {
      return error.code;
    }
    throw error;
  }
  return undefined;
}

describe('the server guard', () => {
  it('passes the confinement probes of fsguard', async () => {
    const { files } = setup();
    await assertConfined(files);
  });

  it('reaches nothing outside its roots, also not through ..', () => {
    const { base, dataDir, files } = setup();
    expect(codeOf(() => files.readSync(path.join(base, 'outside.txt')))).toBe('outside-roots');
    expect(codeOf(() => files.readSync(path.join(dataDir, '..', 'outside.txt')))).toBe('outside-roots');
    expect(codeOf(() => files.writeSync(path.join(base, 'new.txt'), 'x'))).toBe('outside-roots');
    expect(codeOf(() => files.join('uploads', '..', 'server-secret'))).toBe('parent-reference');
  });

  it('gives each root only what the server needs', () => {
    const { dataDir, web, files } = setup();
    writeFileSync(path.join(dataDir, 'server-secret'), `${SECRET}\n`);
    writeFileSync(path.join(dataDir, '.env'), 'KEY=1');
    // The web build is read only, nothing in the data directory is deleted.
    expect(codeOf(() => files.writeSync(path.join(web, 'assets', 'evil.js'), 'x'))).toBe('permission-missing');
    expect(codeOf(() => files.deleteFileSync(path.join(dataDir, 'server-secret')))).toBe('permission-missing');
    expect(codeOf(() => files.readSync(path.join(dataDir, '.env')))).toBe('denied-by-pattern');
    // Uploads: written, read and deleted, never changed.
    const upload = path.join(dataDir, 'files', '0190d4a0-0000-7000-8000-000000000000');
    files.writeSync(upload, 'bytes', { overwrite: false });
    expect(codeOf(() => files.writeSync(upload, 'other'))).toBe('permission-missing');
    files.deleteFileSync(upload);
  });

  it('opens no SQLite file outside its roots', () => {
    const base = mkdtempSync(path.join(tmpdir(), 'hearth-guard-'));
    const files = createServerGuard(path.join(base, 'data'), null);
    expect(codeOf(() => createDatabase(`sqlite:${path.join(base, 'elsewhere', 'x.db')}`, files))).toBe('outside-roots');
    expect(() => createDatabase(`sqlite:${path.join(base, 'data', 'x.db')}`)).toThrow(/server guard/);
  });

  it.skipIf(process.platform === 'win32')('keeps a new secret private to the server', () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'hearth-guard-'));
    loadConfig({ DATA_DIR: dataDir });
    expect(statSync(path.join(dataDir, 'server-secret')).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32')('serves no link out of the web build and no path out of it', async () => {
    const { base, web } = setup();
    symlinkSync(path.join(base, 'outside.txt'), path.join(web, 'assets', 'leak.js'));
    symlinkSync(base, path.join(web, 'up'));
    const server = await createTestServer('sqlite', { webDist: web });
    try {
      expect((await server.request('GET', '/assets/leak.js')).status).toBe(404);
      for (const url of ['/up/outside.txt', '/assets/..%2F..%2Foutside.txt', '/%2e%2e/outside.txt']) {
        expect(await (await server.request('GET', url)).text()).not.toContain('private');
      }
    } finally {
      await server.close();
    }
  });
});
