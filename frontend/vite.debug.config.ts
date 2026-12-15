import path from 'path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Standalone build for the hand debug page (debug-hands/). Separate from the
// Jarvis app so its settings never leak in. Served by scripts/hand_debug_server.py.
export default defineConfig({
  root: path.resolve(import.meta.dirname, 'debug-hands'),
  publicDir: path.resolve(import.meta.dirname, 'public'),
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, './src'),
    },
  },
  build: {
    outDir: path.resolve(import.meta.dirname, 'dist-debug'),
    emptyOutDir: true,
  },
});
