import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const PROJECT_ROOT = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: resolve(PROJECT_ROOT, 'src/ui'),
  base: './',
  plugins: [react()],
  resolve: {
    alias: {
      '@types-ir': resolve(PROJECT_ROOT, 'src/types/ir.ts'),
      '@types-workflow': resolve(PROJECT_ROOT, 'src/types/workflow.ts'),
    },
  },
  server: {
    port: 5173,
    strictPort: false,
  },
  build: {
    outDir: resolve(PROJECT_ROOT, 'dist/ui'),
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2023',
    chunkSizeWarningLimit: 700,
  },
});
