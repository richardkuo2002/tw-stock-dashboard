// 產生 GitHub Pages 用的靜態版：node scripts/build-static.mjs
// 輸出 dist/：public/ 全部檔案 + data/snapshot.json + data/stock/<id>.json + data/history.json + data/meta.json
//
// 環境變數（皆選填）：
//   FINMIND_TOKEN   FinMind token，有的話每小時額度較高，會多產生幾檔個股
//   STOCK_TOP_N     預先產生「成交值前 N 大」個股（預設：無 token 100、有 token 250）。
//                   公開版的自選股存在各訪客瀏覽器的 localStorage，訊號在前端用這些個股資料計算，所以只能加這 N 檔
//   STOCK_CONCURRENCY  同時抓幾檔個股（預設 3）
//   OUT_DIR         輸出目錄（預設 dist）
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';

const ROOT = new URL('../', import.meta.url).pathname;

// 讀 .env（與 server.mjs 相同規則：只取 KEY=VALUE，不覆蓋既有環境變數）
const envFile = join(ROOT, '.env');
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const { buildSnapshot, signalsFor } = await import('../lib/snapshot.mjs');
const { stockHistory } = await import('../lib/sources.mjs');
const { updateHistory, buildHistory, stats: historyStats } = await import('../lib/history.mjs');

const OUT = join(ROOT, process.env.OUT_DIR ?? 'dist');
const hasToken = Boolean(process.env.FINMIND_TOKEN);
// FinMind 免費額度：無 token 約 300 次／小時、有 token 約 600 次／小時。
// 快照本身約用 6 次，個股每檔 2 次，預設值留一些餘裕。
const TOP_N = Number(process.env.STOCK_TOP_N ?? (hasToken ? 250 : 100));
const CONCURRENCY = Math.max(1, Number(process.env.STOCK_CONCURRENCY ?? 3));

const t0 = Date.now();
const log = (...a) => console.log(`[build ${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s]`, ...a);
const fail = (msg) => { console.error(`\n✖ 建置失敗：${msg}\n`); process.exit(1); };

// ---------- 0. 隱私防護：持股資料絕對不能進靜態版 ----------
// 我的持股（portfolio.json、/api/portfolio）與券商同步（broker-sources.json、lib/broker-sources.mjs）只給本機 node server.mjs 使用。
// 這裡不載入 lib/portfolio.mjs、lib/broker-sources.mjs、lib/portfolio-edit.mjs，也不呼叫 /api/portfolio、/api/broker-sources（含寫入用的 cost、adopt）；
// 另外掃描 public/ 與 dist/，發現持股或券商同步資料就讓建置失敗。（test/static-guard.test.mjs 會檢查 import 關係）
const LOCAL_ONLY = new Set(['portfolio-test.html']); // 只給本機測試用的頁面，不複製到 dist
const HOLDING_PATTERNS = [
  // portfolio.json 的格式：同一個物件裡同時有 "shares" 和 "cost"
  /\{[^{}]*"shares"\s*:\s*[\d.]+[^{}]*"cost"\s*:\s*[\d.]+[^{}]*\}/,
  /\{[^{}]*"cost"\s*:\s*[\d.]+[^{}]*"shares"\s*:\s*[\d.]+[^{}]*\}/,
  // /api/portfolio 的回應（被存成靜態檔的話）
  /"costBasis"\s*:/,
  // 券商同步的通用格式（state.json）或快取：positions 陣列裡有 shares，或有 lastSuccessAt
  /"positions"\s*:\s*\[\s*\{[^\]]*"shares"\s*:/,
  /"lastSuccessAt"\s*:/,
  // 成交帳本
  /"fills"\s*:\s*\{\s*"\d{4}-\d{2}-\d{2}"/,
];
async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else out.push(p);
  }
  return out;
}
async function assertNoHoldings(dir, label, { allowLocalOnly = false } = {}) {
  const problems = [];
  for (const file of await walk(dir)) {
    const rel = relative(dir, file);
    const name = basename(file);
    if (/portfolio.*\.json(\.bak)?$/i.test(name)) problems.push(`${rel}：持股檔（或它的 .bak 備份）不能放在${label}`);
    if (/^broker-sources.*\.json$/i.test(name)) problems.push(`${rel}：券商同步設定不能放在${label}`);
    if (/^watchlist\.local.*\.json/i.test(name)) problems.push(`${rel}：本機自選股清單不能放在${label}`);
    if (!allowLocalOnly && LOCAL_ONLY.has(name)) problems.push(`${rel}：本機測試頁不能出現在${label}`);
    if (/(^|\/)api(\/|$)/.test(rel)) problems.push(`${rel}：${label}不能有 api/ 目錄（/api/portfolio、/api/broker-sources 不能被靜態化）`);
    if (/\.(json|js|mjs|html|txt|csv)$/i.test(name)) {
      const text = await readFile(file, 'utf8');
      if (HOLDING_PATTERNS.some((re) => re.test(text))) problems.push(`${rel}：內容看起來是持股或券商同步資料（shares 與 cost、costBasis、positions、lastSuccessAt 或成交帳本）`);
    }
  }
  if (problems.length) fail(`${label} 裡發現持股相關資料，為了保護隱私停止建置：\n  - ${problems.join('\n  - ')}`);
}
await assertNoHoldings(join(ROOT, 'public'), 'public/（靜態版的來源）', { allowLocalOnly: true });

log(`FinMind token：${hasToken ? '有' : '沒有（使用免登入額度）'}，個股：成交值前 ${TOP_N} 大`);

// ---------- 1. 全市場快照 ----------
let snap;
try {
  // 公開版沒有預設自選股：快照的 signals 是空的，訪客自己加的清單在瀏覽器裡計算訊號
  snap = await buildSnapshot([]);
} catch (e) {
  fail(`產生快照時發生例外：${e.stack ?? e.message}`);
}

// 各來源狀態（buildSnapshot 內部失敗只會印 [snapshot] 警告，這裡整理成一張表）
const checks = [
  ['加權指數（FinMind TaiwanStockPrice TAIEX）', snap.taiex.length > 0, `${snap.taiex.length} 天，最新 ${snap.taiex.at(-1)?.date ?? '-'}`],
  ['櫃買指數（FinMind TaiwanStockPrice TPEx）', snap.tpex.length > 0, `${snap.tpex.length} 天`],
  ['匯率（FinMind TaiwanExchangeRate）', snap.usd.length > 0, `${snap.usd.length} 天`],
  ['三大法人（FinMind）', snap.inst.length > 0, `${snap.inst.length} 天`],
  ['融資（FinMind）', snap.margin.length > 0, `${snap.margin.length} 天`],
  ['上市行情（證交所 MI_INDEX）', Boolean(snap.dates.twse), `資料日 ${snap.dates.twse ?? '-'}`],
  ['上櫃行情（櫃買 OpenAPI）', Boolean(snap.dates.tpex), `資料日 ${snap.dates.tpex ?? '-'}`],
  ['上市三大法人（證交所 T86）', snap.foreignTop.length > 0, `${snap.foreignTop.length} 筆`],
  ['產業分類（FinMind TaiwanStockInfo）', snap.industries.some((i) => i.name !== '其他'), `${snap.industries.length} 個產業`],
];
console.log('\n資料來源檢查：');
for (const [name, ok, detail] of checks) console.log(`  ${ok ? '✔' : '✖'} ${name}：${detail}`);
console.log(`  全市場 ${snap.stocks.length} 檔\n`);

// 主要資料都拿不到時，寧可讓這次部署失敗，GitHub Pages 會保留上一版，而不是發佈一個空白的儀表板
if (!snap.taiex.length && !snap.stocks.length) {
  fail('加權指數和全市場行情都抓不到（FinMind 與證交所／櫃買都失敗），請看上方 [snapshot] 警告訊息。');
}
if (!snap.stocks.length) {
  fail('全市場行情抓不到（證交所 MI_INDEX 與櫃買 OpenAPI 都失敗），星系、熱力圖、排行都會是空的。');
}

// ---------- 1b. 全市場歷史資料（證交所／櫃買，和下面的 FinMind 個股同時進行） ----------
// 快照已經抓完證交所當日資料才開始，避免同時對證交所發太多請求
const historyP = updateHistory({ log }).catch((e) => ({ error: e.message }));

// ---------- 2. 輸出靜態檔 ----------
await rm(OUT, { recursive: true, force: true });
await mkdir(join(OUT, 'data', 'stock'), { recursive: true });
await cp(join(ROOT, 'public'), OUT, { recursive: true, filter: (src) => !LOCAL_ONLY.has(basename(src)) });
// 輪動回測結果（node scripts/rrg-backtest.mjs 產生、進 git）跟著 public/ 一起複製；沒有的話回測面板會顯示讀不到
if (!existsSync(join(OUT, 'data', 'rrg-backtest.json'))) log('⚠ 沒有 public/data/rrg-backtest.json：靜態版的輪動回測面板會讀不到結果');

// 在 dist 的 index.html 注入靜態版標記（不改 public/index.html 原檔）
const htmlPath = join(OUT, 'index.html');
const html = await readFile(htmlPath, 'utf8');
const MARK = '<meta name="tw-deck-mode" content="static">';
if (!html.includes('</head>')) fail('public/index.html 找不到 </head>，無法注入靜態版標記');
await writeFile(htmlPath, html.replace('</head>', `${MARK}\n</head>`));

await writeFile(join(OUT, 'data', 'snapshot.json'), JSON.stringify(snap));
await writeFile(join(OUT, '.nojekyll'), '');

// ---------- 3. 個股 ----------
const nameOf = Object.fromEntries(snap.stocks.map((s) => [s[0], s[1]]));
const topByValue = [...snap.stocks].sort((a, b) => b[4] - a[4]).slice(0, TOP_N).map((s) => s[0]);
const ids = topByValue;

const done = [];
const failed = [];
let quotaHit = null;
let next = 0;
async function worker() {
  while (next < ids.length) {
    const id = ids[next++];
    if (quotaHit) { failed.push([id, '略過（FinMind 額度已用完）']); continue; }
    try {
      const h = await stockHistory(id);
      if (!h.candles.length) throw new Error('沒有 K 線資料');
      const name = nameOf[id] ?? id;
      await writeFile(join(OUT, 'data', 'stock', `${id}.json`), JSON.stringify({ ...h, name, signal: signalsFor(h, name) }));
      done.push(id);
      if (done.length % 25 === 0) log(`個股 ${done.length}/${ids.length}`);
    } catch (e) {
      const msg = e.message ?? String(e);
      failed.push([id, msg]);
      // FinMind 超過額度時回 402 / "upper limit"，之後的個股就不用再打了
      if (/HTTP 40[23]|upper limit|額度用完/i.test(msg)) quotaHit = msg;
    }
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker));
// 公開版自選股訊號是用這些個股資料在瀏覽器算的，一檔都沒有時訪客就加不了自選股（只警告，其他面板照常部署）
console.log(`\n  ${done.length ? '✔' : '✖'} 個股資料（FinMind 個股，公開版自選股訊號用）：${done.length}/${ids.length} 檔`);

if (failed.length) {
  console.warn(`\n⚠ ${failed.length} 檔個股沒有產生（前端點到時會顯示提示）：`);
  for (const [id, msg] of failed.slice(0, 20)) console.warn(`  ${id} ${nameOf[id] ?? ''}：${msg}`);
  if (failed.length > 20) console.warn(`  …其餘 ${failed.length - 20} 檔省略`);
  if (quotaHit) console.warn(`  FinMind 額度用完：${quotaHit}（可設定 FINMIND_TOKEN 或調低 STOCK_TOP_N）`);
}

// ---------- 4. 歷史衍生資料 ----------
const historyRun = await historyP;
let historyMeta = null;
try {
  const h = await buildHistory();
  if (!h) throw new Error(historyRun.error ?? '沒有任何歷史資料');
  await writeFile(join(OUT, 'data', 'history.json'), JSON.stringify(h));
  historyMeta = {
    asOf: h.asOf, days: h.dates.length, liquid: h.liquidCount, industries: h.industries.length,
    clusters: h.corr?.clusters.length ?? 0, outliers: h.corr?.outliers.length ?? 0,
    fetched: historyRun.saved ?? 0, requests: historyStats.requests, retries: historyStats.retries, blocked: historyStats.blocked,
    seconds: historyRun.ms ? Math.round(historyRun.ms / 1000) : null, failed: historyRun.failed?.length ?? 0,
  };
  log(`歷史資料：${JSON.stringify(historyMeta)}`);
  if (h.dates.length < 60) console.warn(`⚠ 歷史資料只有 ${h.dates.length} 天（目標 70），報酬序列與分群需要至少 60 天`);
} catch (e) {
  console.warn(`⚠ 歷史資料沒有產生：${e.message}（其他部分照常部署）`);
}

const meta = {
  mode: 'static',
  generatedAt: snap.generatedAt,
  dates: snap.dates,
  topN: TOP_N,
  stocks: done.sort(),
  history: historyMeta,
};
await writeFile(join(OUT, 'data', 'meta.json'), JSON.stringify(meta));

// 最後再掃一次整個 dist/，確定沒有任何持股資料
await assertNoHoldings(OUT, 'dist/');

log(`完成：${OUT}（個股 ${done.length}/${ids.length} 檔）`);
