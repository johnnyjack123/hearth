// Only fsguard's rules: every file access of the server goes through its
// Guard (src/files/guard.ts). fsguard.eslint.config.mjs is a copy from the
// fsguard release the server depends on; update both together.
// Run with `pnpm --filter @hearth/server lint:files` (CI does).
import tseslint from 'typescript-eslint';
import fsguard from './fsguard.eslint.config.mjs';

export default [
  // Tests set up folders and files around the guard on purpose.
  { ignores: ['test/**', 'dist/**', 'data/**'] },
  ...fsguard,
  { files: ['**/*.{ts,mts,cts,tsx}'], languageOptions: { parser: tseslint.parser } },
];
