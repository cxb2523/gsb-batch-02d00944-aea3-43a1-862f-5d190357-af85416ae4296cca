import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

// Minimal config for the throwaway renderer-sync harness; the app's own vite.config.ts
// pulls in Tailwind/React plugin chains the harness page does not need.
export default defineConfig({
  root: fileURLToPath(new URL('./harness', import.meta.url)),
  resolve: {
    alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) },
  },
  server: {
    port: 5199,
    host: '127.0.0.1',
    strictPort: true,
  },
  logLevel: 'warn',
});
