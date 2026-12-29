import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * Variables the image or `docker-compose.yml` sets for the server; nobody
 * puts them into `.env`.
 */
const INTERNAL = new Set(['HOST', 'PORT', 'DATA_DIR', 'WEB_DIST', 'MARKITDOWN_URL']);

/** Names from before the renaming in 0.2.0 that still work but are no longer documented. */
const LEGACY = /^HARNESS_/;

const READMES = ['README.md', 'README.de.md'];

function read(file: string): string {
  return readFileSync(path.join(ROOT, file), 'utf8');
}

/** The keys of `envSchema` in `config.ts`: everything the server reads from its environment. */
function serverVariables(): string[] {
  const source = read('apps/server/src/config.ts');
  const start = source.indexOf('const envSchema = z.object({');
  const end = source.indexOf('});', start);
  expect(start).toBeGreaterThan(-1);
  return [...source.slice(start, end).matchAll(/^\s+([A-Z][A-Z0-9_]*):/gm)].map((match) => match[1]!);
}

/** The variables `docker-compose.yml` interpolates. */
function composeVariables(): string[] {
  return [...read('docker-compose.yml').matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)].map((match) => match[1]!);
}

/** The names the `.env` template of a README sets, also commented out ones. */
function templateVariables(file: string): string[] {
  const block = /<!-- env-template -->([\s\S]*?)<!-- \/env-template -->/.exec(read(file))?.[1];
  expect(block, `${file} has no env template`).toBeDefined();
  return [...new Set([...block!.matchAll(/^#? ?([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1]!))].sort();
}

// The template replaced .env.example (28.12., wish of the user): it lives in
// the READMEs with an explanation per variable, and this test keeps it
// complete when the server or the compose file learns a new variable.
describe('the .env template in the READMEs', () => {
  const wanted = [...new Set([...serverVariables(), ...composeVariables()])]
    .filter((name) => !INTERNAL.has(name) && !LEGACY.test(name))
    .sort();

  it('finds the variables of server and compose file', () => {
    expect(wanted).toContain('PUBLIC_URL');
    expect(wanted).toContain('IMPORT_MB_PER_DAY');
    expect(wanted).toContain('HEARTH_BIND');
  });

  for (const file of READMES) {
    it(`explains every variable in ${file}`, () => {
      const named = new Set(templateVariables(file));
      expect(wanted.filter((name) => !named.has(name))).toEqual([]);
    });
  }

  it('names the same variables in both languages', () => {
    expect(templateVariables('README.de.md')).toEqual(templateVariables('README.md'));
  });
});
