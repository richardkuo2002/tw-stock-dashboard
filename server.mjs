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

const { buildSnapshot, buildSignals } = await import('./lib/snapshot.mjs');
const { loadWatchlist, saveWatchlist, WatchlistError, WATCHLIST_MAX } = await import('./lib/watchlist.mjs');
const { stockHistory } = await import('./lib/sources.mjs');
const { signalsFor } = await import('./lib/snapshot.mjs');
const { loadAllHoldings, computePortfolio, PortfolioError } = await import('./lib/portfolio.mjs');
const { loadSourcesConfig, triggerSync, TriggerError } = await import('./lib/broker-sources.mjs');
const { getHistory } = await import('./lib/history.mjs');
const { handleEditApi } = await import('./lib/portfolio-edit.mjs');
const { corporateActions, fetchRawEvents } = await import('./lib/corporate-actions.mjs');
const { dividendIncome, fetchCashDividends } = await import('./lib/dividends.mjs');
const { monthlyReview, fetchMonthCloses } = await import('./lib/review.mjs');
const { finmind } = await import('./lib/sources.mjs');
const { cached } = await import('./lib/cache.mjs');

const config = JSON.parse(await readFile(new URL('./config.json', import.meta.url), 'utf8'));
const PORT = Number(process.env.PORT ?? config.port ?? 5173);
// 只聽本機：同一個網路的其他電腦連不到（持股資料只給這台電腦看）
const HOST = '127.0.0.1';
const PUBLIC = new URL('./public/', import.meta.url).pathname;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };

let snap = null;
let snapAt = 0;
let building = null;
// 自選股存檔後加一，正在建的快照如果用的是舊清單，建好後再補算一次訊號
let watchVer = 0;
async function getSnapshot() {
  if (snap && Date.now() - snapAt < 5 * 60_000) return snap;
  const ver = watchVer;
  building ??= loadWatchlist().then(buildSnapshot)
    .then(async (s) => {
      if (ver !== watchVer) s.signals = await buildSignals(await loadWatchlist(), nameMap(s));
      snap = s; snapAt = Date.now(); return s;
    })
    .finally(() => { building = null; });
  return snap && !building ? snap : building;
}

const send = (res, code, body, type = 'application/json; charset=utf-8') => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};

// 擋掉 DNS rebinding：Host 必須是本機名稱，其他網站的網頁就算騙瀏覽器連到 127.0.0.1 也拿不到持股
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const isLocalHost = (req) => LOCAL_HOSTS.includes((req.headers.host ?? '').replace(/:\d+$/, ''));

// 我的持股：每次都重新讀檔，改完 portfolio.json 重新整理就生效
async function portfolioApi(req, res) {
  if (!isLocalHost(req)) return send(res, 403, { error: '持股資料只開放本機（localhost）讀取' });
  let lots, sync, notices;
  try {
    ({ lots, sync, notices } = await loadAllHoldings());
  } catch (e) {
    if (!(e instanceof PortfolioError)) throw e;
    return send(res, e.code === 'missing' ? 404 : 422, { error: e.message, code: e.code, details: e.details });
  }
  const s = await getSnapshot().catch(() => null);
  const ids = [...new Set(lots.map((l) => l.id))];
  const hist = {};
  await Promise.all(ids.map(async (id) => { try { hist[id] = await stockHistory(id); } catch {} }));
  const signalOf = (h, name) => { try { return signalsFor(h, name); } catch { return null; } };
  const body = { ...computePortfolio(lots, s, hist, signalOf), snapshotAt: s?.generatedAt ?? null };
  // 有設定券商來源時才多 sync／notices 兩個區塊；沒設定時回應和以前一樣
  if (sync) Object.assign(body, { sync, notices });
  return send(res, 200, body);
}

// 持股除權事件提醒（現增、配股、減資）：防護同 /api/portfolio。另開一支 API，FinMind 慢的時候不拖慢持股面板。
async function corpActionsApi(req, res) {
  if (!isLocalHost(req)) return send(res, 403, { error: '持股資料只開放本機（localhost）讀取' });
  let lots, sync;
  try {
    ({ lots, sync } = await loadAllHoldings());
  } catch (e) {
    if (!(e instanceof PortfolioError)) throw e;
    return send(res, e.code === 'missing' ? 404 : 422, { error: e.message });
  }
  const fetchRaw = (id, start) => fetchRawEvents(id, start, { finmind, cached });
  return send(res, 200, await corporateActions(lots, sync, { fetchRaw }));
}

// 股利與真實報酬（估算已領的現金股利）：防護同 /api/portfolio，另開一支 API，FinMind 慢的時候不拖慢持股面板。
async function dividendsApi(req, res) {
  if (!isLocalHost(req)) return send(res, 403, { error: '持股資料只開放本機（localhost）讀取' });
  let lots, sync, fills;
  try {
    ({ lots, sync, fills } = await loadAllHoldings());
  } catch (e) {
    if (!(e instanceof PortfolioError)) throw e;
    return send(res, e.code === 'missing' ? 404 : 422, { error: e.message });
  }
  const fetchRaw = (id, start) => fetchCashDividends(id, start, { finmind, cached });
  return send(res, 200, await dividendIncome(lots, sync, fills, { fetchRaw }));
}

// 每月回顧（當月買賣、已實現損益、持股變化、組合 vs 加權指數）：防護同 /api/portfolio；成交帳本只在這裡用，回應只有算好的結果
async function reviewApi(req, res, month) {
  if (!isLocalHost(req)) return send(res, 403, { error: '持股資料只開放本機（localhost）讀取' });
  let lots, sync, fills;
  try {
    ({ lots, sync, fills } = await loadAllHoldings());
  } catch (e) {
    if (!(e instanceof PortfolioError)) throw e;
    return send(res, e.code === 'missing' ? 404 : 422, { error: e.message });
  }
  const names = nameMap(await getSnapshot().catch(() => null));
  const fetchCloses = (id, m) => fetchMonthCloses(id, m, { finmind, cached });
  try {
    return send(res, 200, await monthlyReview(month || undefined, { lots, sync, fills, names, fetchCloses }));
  } catch (e) {
    if (e instanceof RangeError) return send(res, 400, { error: e.message });
    throw e;
  }
}

// 立即同步：POST /api/broker-sources/<id>/sync
// 只接受本機 Host、只接受 POST，而且要帶自訂標頭 X-TW-Deck（其他網站的網頁送不出這個標頭，避免被跨站觸發）。
// 只會執行設定檔裡那個來源的 trigger（受限金鑰，不帶任何指令內容），不接受任何參數。
async function brokerSyncApi(req, res, id) {
  if (!isLocalHost(req)) return send(res, 403, { error: '只開放本機（localhost）' });
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(res, 405, { error: '只接受 POST' }); }
  const origin = req.headers.origin;
  if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)) return send(res, 403, { error: '只開放本機網頁觸發' });
  if (req.headers['x-tw-deck'] !== '1') return send(res, 403, { error: '缺少 X-TW-Deck 標頭' });
  const cfg = await loadSourcesConfig();
  const src = cfg?.sources.find((x) => x.id === id && x.enabled);
  if (!src) return send(res, 404, { error: '沒有這個同步來源' });
  try {
    triggerSync(src).catch((e) => console.error('[broker-sync]', e.message));
  } catch (e) {
    if (!(e instanceof TriggerError)) throw e;
    if (e.retryAfter) res.setHeader('Retry-After', String(e.retryAfter));
    return send(res, e.status, { error: e.message, retryAfter: e.retryAfter ?? null });
  }
  return send(res, 202, { ok: true, syncing: true, cooldownSec: src.trigger.cooldownSec, waitSec: src.trigger.waitSec });
}

const nameMap = (s) => Object.fromEntries((s?.stocks ?? []).map((x) => [x[0], x[1]]));

// 自選股：GET /api/watchlist 讀清單；POST /api/watchlist {"ids":[...]} 整份存檔，回傳新的清單與重新算好的訊號。
// 防護比照 /api/broker-sources/<id>/sync：只開放本機 Host、寫入只接受 POST、Origin 有帶時必須是本機、要帶 X-TW-Deck: 1。
async function watchlistApi(req, res) {
  if (!isLocalHost(req)) return send(res, 403, { error: '只開放本機（localhost）' });
  if (req.method === 'GET') return send(res, 200, { ids: await loadWatchlist(), max: WATCHLIST_MAX });
  if (req.method !== 'POST') { res.setHeader('Allow', 'GET, POST'); return send(res, 405, { error: '只接受 GET 或 POST' }); }
  const origin = req.headers.origin;
  if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)) return send(res, 403, { error: '只開放本機網頁修改' });
  if (req.headers['x-tw-deck'] !== '1') return send(res, 403, { error: '缺少 X-TW-Deck 標頭' });
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 4096) return send(res, 413, { error: '資料太大' });
  }
  let ids;
  try {
    ids = await saveWatchlist(JSON.parse(raw || '{}').ids);
  } catch (e) {
    if (e instanceof SyntaxError) return send(res, 400, { error: '格式不是 JSON' });
    if (e instanceof WatchlistError) return send(res, e.status, { error: e.message });
    throw e;
  }
  watchVer++;
  // 不用等五分鐘的快取：直接用新清單補算訊號，換掉快取裡的 signals
  const s = snap ?? (await getSnapshot().catch(() => null));
  const signals = await buildSignals(ids, nameMap(s));
  if (snap) snap = { ...snap, signals };
  return send(res, 200, { ids, signals });
}

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/api/snapshot') return send(res, 200, await getSnapshot());
    if (url.pathname === '/api/portfolio') return await portfolioApi(req, res);
    if (url.pathname === '/api/corp-actions') return await corpActionsApi(req, res);
    if (url.pathname === '/api/dividends') return await dividendsApi(req, res);
    if (url.pathname === '/api/review') return await reviewApi(req, res, url.searchParams.get('month'));
    if (url.pathname === '/api/watchlist') return await watchlistApi(req, res);
    const bs = url.pathname.match(/^\/api\/broker-sources\/([a-z0-9-]{1,32})\/sync$/);
    if (bs) return await brokerSyncApi(req, res, bs[1]);
    // 從面板寫入成本基準、處理重複（只在使用者按下儲存／確認時呼叫，防護見 lib/portfolio-edit.mjs）
    if (await handleEditApi(req, res, url.pathname)) return;
    // 全市場歷史衍生資料（類股輪動、相關分群、籌碼）；第一次會在背景補 70 天，期間回傳 status.ready=false
    if (url.pathname === '/api/history') return send(res, 200, await getHistory());
    const m = url.pathname.match(/^\/api\/stock\/(\d{4,6}[A-Z]?)$/);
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
}).listen(PORT, HOST, () => {
  console.log(`台股戰情室：http://localhost:${PORT}（只開放本機連線）`);
  getSnapshot().catch((e) => console.error('預先載入失敗：', e.message));
});
