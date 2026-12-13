// The stylesheet comes from the web app's own `katex`, the HTML from the copy
// rehype-katex imports (through @streamdown/math). KaTeX 0.19 renamed its CSS
// classes (`.accent` → `.katex-accent`, `.sizing` → `.katex-sizing` …): with
// the 0.19 stylesheet on 0.16 HTML, vector arrows sat under the letter,
// subscripts were full size and `\boxed` collapsed into a vertical bar.
// Run: node --test apps/web/e2e/katex.test.mjs
import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/** Finds a package the way Node does from inside `from`, through pnpm's links. */
function packageDir(from, name) {
  for (let dir = from; ; dir = dirname(dir)) {
    if (basename(dir) !== 'node_modules') {
      const candidate = join(dir, 'node_modules', name);
      if (existsSync(join(candidate, 'package.json'))) {
        return realpathSync(candidate);
      }
    }
    if (dirname(dir) === dir) {
      throw new Error(`${name} not found from ${from}`);
    }
  }
}

const version = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;

test('the KaTeX stylesheet matches the KaTeX that renders', () => {
  const web = fileURLToPath(new URL('..', import.meta.url));
  const rendering = packageDir(packageDir(packageDir(web, '@streamdown/math'), 'rehype-katex'), 'katex');
  const styling = packageDir(web, 'katex');
  assert.equal(version(styling), version(rendering), 'set "katex" in apps/web/package.json to the version rehype-katex uses');
});
