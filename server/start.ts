/**
 * Production-style server: serves the built app (npm run build) and the API.
 *   npm run build && npm start   →  http://localhost:8787
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { handleApi } from './api';
import { llmMode } from './env';

const DIST = path.join(process.cwd(), 'dist');
const PORT = Number(process.env.PORT ?? 8787);
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };

http
  .createServer(async (req, res) => {
    if (await handleApi(req, res)) return;
    const urlPath = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
    let file = path.join(DIST, urlPath);
    if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, 'index.html');
    res.setHeader('Content-Type', TYPES[path.extname(file)] ?? 'application/octet-stream');
    fs.createReadStream(file).pipe(res);
  })
  .listen(PORT, () => console.log(`Biosignal Reflection on http://localhost:${PORT}  (LLM: ${llmMode()})`));
