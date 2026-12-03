// 台股戰情室：node server.mjs，然後開 http://localhost:5173
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';

// 讀 .env（只取 KEY=VALUE，不覆蓋既有環境變數）
const envFile = new URL('./.env', import.meta.url).pathname;
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const { buildSnapshot } = await import('./lib/snapshot.mjs');
const { stockHistory } = await import('./lib/sources.mjs');
const { signalsFor } = await import('./lib/snapshot.mjs');

const config = JSON.parse(await readFile(new URL('./config.json', import.meta.url), 'utf8'));
const PORT = Number(process.env.PORT ?? config.port ?? 5173);
const PUBLIC = new URL('./public/', import.meta.url).pathname;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };

let snap = null;
let snapAt = 0;
let building = null;
async function getSnapshot() {
  if (snap && Date.now() - snapAt < 5 * 60_000) return snap;
  building ??= buildSnapshot(config.watchlist)
    .then((s) => { snap = s; snapAt = Date.now(); return s; })
    .finally(() => { building = null; });
  return snap && !building ? snap : building;
}

const send = (res, code, body, type = 'application/json; charset=utf-8') => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/api/snapshot') return send(res, 200, await getSnapshot());
    const m = url.pathname.match(/^\/api\/stock\/([1-9]\d{3})$/);
    if (m) {
      const h = await stockHistory(m[1]);
      return send(res, 200, { ...h, signal: signalsFor(h, url.searchParams.get('name') ?? m[1]) });
    }
    const path = normalize(join(PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname));
    if (!path.startsWith(PUBLIC)) return send(res, 403, 'forbidden', 'text/plain');
    const body = await readFile(path);
    return send(res, 200, body, TYPES[extname(path)] ?? 'application/octet-stream');
  } catch (err) {
    if (err.code === 'ENOENT') return send(res, 404, 'not found', 'text/plain');
    console.error(err);
    return send(res, 500, { error: err.message });
  }
}).listen(PORT, () => {
  console.log(`台股戰情室：http://localhost:${PORT}`);
  getSnapshot().catch((e) => console.error('預先載入失敗：', e.message));
});
