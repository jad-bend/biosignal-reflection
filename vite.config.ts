import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { handleApi } from './server/api';

/** Mounts the local API (server/api.ts) inside the dev server: one `npm run dev`. */
function localApi(): Plugin {
  return {
    name: 'biosignal-reflection-api',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!(await handleApi(req, res))) next();
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), ...(process.env.VITEST ? [] : [localApi()])],
  server: { port: 5173 },
  test: { include: ['tests/**/*.test.ts'] },
} as never);
