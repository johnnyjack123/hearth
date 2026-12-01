import { defineConfig } from 'tsup';

export default defineConfig({
  // The page converter runs in a worker of its own (`src/webfetch/converter.ts`).
  entry: { index: 'src/index.ts', 'convert-worker': 'src/webfetch/convert-worker.ts' },
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  // Workspace packages ship TypeScript sources, so they are bundled; npm
  // dependencies stay external and are installed in the production image.
  noExternal: [/^@hearth\//],
});
