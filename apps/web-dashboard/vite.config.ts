import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * In production the API serves this bundle itself, so the app talks to a relative
 * `/api/...` path on its own origin. The dev server reproduces that by proxying the same
 * paths to the local API, which keeps the browser on one origin in both cases — no CORS
 * configuration, and no build-time switch between absolute and relative URLs.
 *
 * `base: './'` so the built asset paths are relative, which lets the API serve the bundle
 * from a sub-path without the HTML asking for `/assets/...` at the domain root.
 */
export default defineConfig({
  base: './',
  plugins: [react()],
  server: {
    proxy: {
      '/api': {
        target: process.env.VITE_API_TARGET ?? 'http://localhost:3000',
        changeOrigin: true,
      },
    },
  },
  build: {
    // Lands at apps/web-dashboard/dist, which is what the API looks for and what the
    // Dockerfile copies out of the build stage.
    outDir: 'dist',
    emptyOutDir: true,
  },
});
