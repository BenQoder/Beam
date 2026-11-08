import { build } from 'vite';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url));
// A standalone entry avoids a new shared-chunk request before preconnection.
await build({ configFile: false, root, logLevel: 'warn', build: {
  outDir: resolve(root, 'dist'), emptyOutDir: false,
  lib: { entry: resolve(root, 'src/bootstrap.ts'), formats: ['es'], fileName: () => 'bootstrap.js' },
  rollupOptions: { output: { inlineDynamicImports: true } },
} });
