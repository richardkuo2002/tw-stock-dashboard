// 全市場歷史資料層：每天一個不可變的檔案 data/history/YYYY-MM-DD.json，再算出前端要用的衍生資料。
//
// 資料來源（都能指定日期）：
//   上市行情   證交所 MI_INDEX  https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=YYYYMMDD&type=ALLBUT0999&response=json
//   上市法人   證交所 T86       https://www.twse.com.tw/rwd/zh/fund/T86?date=YYYYMMDD&selectType=ALLBUT0999&response=json
//   上櫃行情   櫃買中心         https://www.tpex.org.tw/www/zh-tw/afterTrading/otc?date=YYYY/MM/DD&type=EW&response=json
//   上櫃法人   櫃買中心         https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade?type=Daily&sect=EW&date=YYYY/MM/DD&response=json
//
// 抓取規則：每個網站各自排隊、間隔至少 3 秒（兩個網站可以同時進行）；失敗重試並拉長等待。
// 週末直接跳過；平日證交所回「沒有符合條件的資料」且日期已經過去，記成休市（closed.json），之後不再問。
// 今天的資料要四個來源都齊了才寫檔，不完整就等下次。
//
// 衍生資料的公式與參數見 docs/history-data.md 與下方 PARAMS。
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { industries as loadIndustries } from './sources.mjs';

export const DIR = new URL('../data/history/', import.meta.url).pathname;
const CLOSED_FILE = join(DIR, 'closed.json');
const UA = { 'User-Agent': 'Mozilla/5.0 (tw-stock-dashboard)', Accept: 'application/json' };

export const PARAMS = {
  days: 70,              // 保留／補足的交易日數
  keepFiles: 100,        // 磁碟上最多保留幾天（多的刪掉）
  gapMs: 3000,           // 同一個網站兩次請求的最小間隔
  dayConcurrency: 3,     // 同時處理幾天
  maxLookbackDays: 150,  // 往回找交易日最多看幾個日曆天
  todayAfterHour: 14,    // 台灣時間幾點以後才嘗試抓今天
  retLen: 60,            // 報酬序列長度（交易日）
  liquidValue: 5e7,      // 近 20 日平均成交值門檻（元）
  liquidMinDays: 54,     // 60 天裡至少要有幾天有成交
  volRatioDays: 20,      // 量比：今天量 ÷ 前 20 日平均量
  rsWindow: 14,          // JdK RS-Ratio／RS-Momentum 的標準化視窗
  rsMomLag: 1,           // RS-Momentum 用 RS-Ratio 幾天前的值算變化率
  rsSmooth: 3,           // RS-Ratio／RS-Momentum 最後再做 EMA 平滑的天數（1＝不平滑）
  trailDays: 10,         // 輪動圖軌跡天數
  stockRrgMinValue: 1e7, // 個股 RRG（輪動圖下鑽用）：近 20 日平均成交值至少幾元才計算
  industryMinCount: 3,   // 產業至少幾檔才計算
  topCorr: 5,            // 每檔列出幾個最相關的股票
  clusters: 20,          // k-means 分群數（空的群會被拿掉）
  outlierZ: 2,           // 脫隊：與所屬分群今天平均的距離 ≥ 幾個標準差
  outlierClusterMove: 0.5, // 脫隊：所屬分群今天平均漲跌幅絕對值至少幾 %
  outlierMinCluster: 5,  // 脫隊：分群至少幾檔才判斷
};

// ---------- 小工具 ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (s) => {
  if (s == null) return NaN;
  const n = parseFloat(String(s).replace(/,/g, '').replace(/<[^>]*>/g, '').trim());
  return Number.isFinite(n) ? n : NaN;
};
export const twNow = () => new Date(Date.now() + 8 * 3600_000); // 用 UTC 欄位讀出台灣時間
export const twToday = () => twNow().toISOString().slice(0, 10);
export const addDays = (iso, d) => new Date(Date.parse(iso + 'T00:00:00Z') + d * 86400_000).toISOString().slice(0, 10);
export const isWeekend = (iso) => [0, 6].includes(new Date(iso + 'T00:00:00Z').getUTCDay());

export class NoData extends Error {}

// 每個網站一條佇列：上一個請求結束後至少隔 gapMs 才發下一個
const hosts = new Map();
export const stats = { requests: 0, retries: 0, blocked: 0 };
function enqueue(host, fn, gapMs = PARAMS.gapMs) {
  const h = hosts.get(host) ?? { tail: Promise.resolve(), last: 0 };
  hosts.set(host, h);
  const run = h.tail.then(async () => {
    const wait = h.last + gapMs - Date.now();
    if (wait > 0) await sleep(wait);
    try { return await fn(); } finally { h.last = Date.now(); }
  });
  h.tail = run.catch(() => {});
  return run;
}

// 抓 JSON：非 JSON（被擋時常回 HTML）、HTTP 錯誤都重試，等待時間逐次拉長。gapMs：這個網站兩次請求的最小間隔
export async function getJson(url, { retries = 3, gapMs } = {}) {
  const host = new URL(url).host;
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    if (i > 0) { stats.retries++; await sleep([0, 5_000, 20_000, 60_000][i] ?? 60_000); }
    try {
      return await enqueue(host, async () => {
        stats.requests++;
        const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30_000), redirect: 'manual' });
        if (res.status >= 300) { if ([302, 307, 403, 429].includes(res.status)) stats.blocked++; throw new Error(`HTTP ${res.status} ${url}`); }
        const text = await res.text();
        try { return JSON.parse(text); } catch { stats.blocked++; throw new Error(`不是 JSON（可能被擋）：${text.slice(0, 80)}`); }
      }, gapMs);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

// ---------- 四個來源 ----------
const ymd = (iso) => iso.replace(/-/g, '');
const slash = (iso) => encodeURIComponent(iso.replace(/-/g, '/'));
export const ID_RE = /^[1-9]\d{3}$/; // 只收一般股票（四碼、不含 ETF／權證）

// 解析證交所 MI_INDEX 回應（也給 lib/history-long.mjs 用）：
// rows 每列 [id, name, mkt, close, chg, vol, val, open]；taiexTR 是發行量加權股價報酬指數（含息）
export function parseTwseQuotes(j, iso) {
  if (j.stat !== 'OK') throw new NoData(`MI_INDEX ${iso}：${j.stat}`);
  if (j.date !== ymd(iso)) throw new Error(`MI_INDEX 回傳日期 ${j.date} ≠ ${iso}`);
  const table = j.tables?.find((t) => t.fields?.[0] === '證券代號' && t.data?.length > 500);
  if (!table) throw new NoData(`MI_INDEX ${iso}：沒有個股收盤表`);
  const allIdx = j.tables.flatMap((t) => t.data ?? []);
  const idx = allIdx.find((r) => r[0] === '發行量加權股價指數');
  const tr = allIdx.find((r) => r[0] === '發行量加權股價報酬指數');
  const rows = [];
  for (const r of table.data) {
    if (!ID_RE.test(r[0])) continue;
    const close = num(r[8]);
    if (!Number.isFinite(close)) continue; // 當天沒成交
    const sign = String(r[9]).replace(/<[^>]*>/g, '').trim();
    const diff = num(r[10]);
    // X＝除權息等不比價，漲跌另外用前一天收盤算
    const chg = sign === 'X' || !Number.isFinite(diff) ? null : sign === '-' ? -diff : diff;
    rows.push([r[0], r[1].trim(), 0, close, chg, num(r[2]), num(r[4]), num(r[5])]);
  }
  return { taiex: idx ? num(idx[1]) : null, taiexTR: tr ? num(tr[1]) : null, rows };
}
const twseQuotes = async (iso, opt) =>
  parseTwseQuotes(await getJson(`https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=${ymd(iso)}&type=ALLBUT0999&response=json`, opt), iso);

async function twseInst(iso) {
  const j = await getJson(`https://www.twse.com.tw/rwd/zh/fund/T86?date=${ymd(iso)}&selectType=ALLBUT0999&response=json`);
  if (j.stat !== 'OK') throw new NoData(`T86 ${iso}：${j.stat}`);
  if (j.date && j.date !== ymd(iso)) throw new Error(`T86 回傳日期 ${j.date} ≠ ${iso}`);
  const map = {};
  for (const r of j.data) {
    const id = r[0].trim();
    if (ID_RE.test(id)) map[id] = [num(r[4]) + num(r[7]), num(r[10]), num(r[11])]; // 外資（含外資自營）、投信、自營商
  }
  return map;
}

// 解析櫃買行情回應：rows 每列 [id, name, mkt, close, chg, vol, val, open]
export function parseTpexQuotes(j, iso) {
  const t = j.tables?.[0];
  if (!t || !t.totalCount || !t.data?.length) throw new NoData(`櫃買行情 ${iso}：沒有資料`);
  if (j.date && j.date !== ymd(iso)) throw new Error(`櫃買行情回傳日期 ${j.date} ≠ ${iso}`);
  const rows = [];
  for (const r of t.data) {
    if (!ID_RE.test(r[0])) continue;
    const close = num(r[2]);
    if (!Number.isFinite(close)) continue;
    const c = String(r[3]).trim();
    const chg = /^[+-]?\d/.test(c) ? num(c) : c === '' || c === '0' ? 0 : null; // 除息／除權 → null
    rows.push([r[0], r[1].trim(), 1, close, chg, num(r[7]), num(r[8]), num(r[4])]);
  }
  return { rows };
}
const tpexQuotes = async (iso, opt) =>
  parseTpexQuotes(await getJson(`https://www.tpex.org.tw/www/zh-tw/afterTrading/otc?date=${slash(iso)}&type=EW&response=json`, opt), iso);

async function tpexInst(iso) {
  const j = await getJson(`https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade?type=Daily&sect=EW&date=${slash(iso)}&response=json`);
  const t = j.tables?.[0];
  if (!t || !t.totalCount || !t.data?.length) throw new NoData(`櫃買法人 ${iso}：沒有資料`);
  if (j.date && j.date !== ymd(iso)) throw new Error(`櫃買法人回傳日期 ${j.date} ≠ ${iso}`);
  const map = {};
  for (const r of t.data) {
    const id = String(r[0]).trim();
    // 欄位：外資(不含自營) 2-4、外資自營 5-7、外資合計 8-10、投信 11-13、自營(自行) 14-16、自營(避險) 17-19、自營合計 20-22、三大合計 23
    if (ID_RE.test(id)) map[id] = [num(r[10]), num(r[13]), num(r[22])];
  }
  return map;
}

// ---------- 存檔 ----------
async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; }
}
export async function writeAtomic(file, data) {
  const tmp = file + '.tmp';
  await writeFile(tmp, JSON.stringify(data));
  await rename(tmp, file);
}
export async function listDays() {
  try {
    return (await readdir(DIR)).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).map((f) => f.slice(0, 10)).sort();
  } catch { return []; }
}
export const readDay = (iso) => readJson(join(DIR, `${iso}.json`), null);

const FIELDS = ['id', 'name', 'mkt', 'close', 'chg', 'vol', 'val', 'foreign', 'trust', 'dealer'];

// 抓一天：回傳 'saved' | 'closed' | 'incomplete'
async function fetchDay(iso, today) {
  const isToday = iso === today;
  let tw;
  try {
    tw = await twseQuotes(iso);
  } catch (e) {
    if (e instanceof NoData) return isToday ? 'incomplete' : 'closed';
    throw e;
  }
  const soft = (p) => p.catch((e) => { if (e instanceof NoData) return null; throw e; });
  const [twI, tpQ, tpI] = await Promise.all([soft(twseInst(iso)), soft(tpexQuotes(iso)), soft(tpexInst(iso))]);
  // 今天：四個都要有；過去的日子：上市法人一定要有，上櫃若官方回「沒有資料」就記成缺漏
  if (!twI || (isToday && (!tpQ || !tpI))) return 'incomplete';
  const inst = { ...(tpI ?? {}), ...twI };
  const rows = [...tw.rows, ...(tpQ?.rows ?? [])].map((r) => [...r.slice(0, 7), ...(inst[r[0]] ?? [0, 0, 0])]);
  const missing = [!tpQ && 'tpexQuotes', !tpI && 'tpexInst'].filter(Boolean);
  await writeAtomic(join(DIR, `${iso}.json`), { v: 1, date: iso, taiex: tw.taiex, fields: FIELDS, missing, rows });
  return 'saved';
}

// 補足最近 PARAMS.days 個交易日；已經有的日期不重抓
export async function updateHistory({ days = PARAMS.days, log = () => {} } = {}) {
  const t0 = Date.now();
  const req0 = stats.requests;
  await mkdir(DIR, { recursive: true });
  const have = new Set(await listDays());
  const closed = new Set(await readJson(CLOSED_FILE, []));
  const today = twToday();
  const hour = twNow().getUTCHours();
  const result = { saved: [], closed: [], incomplete: [], failed: [] };

  // 由新到舊列出最近 days 個「可能是交易日」的日期裡還沒有檔案的；遇到休市日名額會往前遞補
  const tried = new Set();
  const pending = () => {
    const out = [];
    let counted = 0;
    for (let back = 0; back < PARAMS.maxLookbackDays && counted < days; back++) {
      const d = addDays(today, -back);
      if (isWeekend(d) || closed.has(d)) continue;
      if (d === today && hour < PARAMS.todayAfterHour) continue;
      counted++;
      if (!have.has(d) && !tried.has(d)) out.push(d);
    }
    return out;
  };

  let batch = pending();
  if (batch.length) log(`歷史資料：已有 ${have.size} 天，要補 ${batch.length} 天（${batch.at(-1)} ～ ${batch[0]}）`);
  while (batch.length) {
    // 同時處理 dayConcurrency 天：佇列一直有事做，又能讓檔案陸續寫入（中途中斷也不白抓）
    const todo = batch.slice();
    await Promise.all(Array.from({ length: PARAMS.dayConcurrency }, async () => { for (let d; (d = todo.shift()); ) {
      tried.add(d);
      try {
        const r = await fetchDay(d, today);
        result[r].push(d);
        if (r === 'closed') closed.add(d);
        if (r === 'saved') {
          have.add(d);
          if (result.saved.length % 10 === 0) log(`歷史資料：已存 ${result.saved.length} 天（請求 ${stats.requests - req0} 次，${((Date.now() - t0) / 1000).toFixed(0)} 秒）`);
        }
      } catch (e) {
        result.failed.push([d, e.message]);
      }
    } }));
    await writeAtomic(CLOSED_FILE, [...closed].sort());
    batch = pending();
    if (batch.length) log(`歷史資料：遇到 ${result.closed.length} 個休市日，往前再補 ${batch.length} 天`);
  }

  // 只留最近 keepFiles 天
  const all = await listDays();
  for (const d of all.slice(0, Math.max(0, all.length - PARAMS.keepFiles))) await unlink(join(DIR, `${d}.json`)).catch(() => {});

  const summary = {
    ms: Date.now() - t0, requests: stats.requests - req0, days: Math.min(all.length, PARAMS.keepFiles),
    saved: result.saved.length, closed: result.closed.sort(), incomplete: result.incomplete, failed: result.failed,
  };
  if (tried.size || result.failed.length) {
    log(`歷史資料：新存 ${summary.saved} 天、休市 ${summary.closed.length} 天、未完整 ${summary.incomplete.length} 天、失敗 ${summary.failed.length} 天，` +
      `請求 ${summary.requests} 次，耗時 ${(summary.ms / 1000).toFixed(1)} 秒，現有 ${summary.days} 天`);
    for (const [d, m] of result.failed.slice(0, 5)) log(`  失敗 ${d}：${m}`);
  }
  return summary;
}

// ---------- 數學 ----------
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const sd = (a, m = mean(a)) => Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, a.length - 1));
const r2 = (x, d = 2) => (Number.isFinite(x) ? +x.toFixed(d) : null);

function rolling(series, n, fn) {
  return series.map((_, i) => {
    if (i + 1 < n) return NaN;
    const w = series.slice(i + 1 - n, i + 1);
    return w.some((x) => !Number.isFinite(x)) ? NaN : fn(w);
  });
}
function ema(series, n) {
  if (n <= 1) return series.slice();
  const k = 2 / (n + 1);
  let prev = NaN;
  return series.map((x) => {
    if (!Number.isFinite(x)) return (prev = NaN);
    prev = Number.isFinite(prev) ? prev + k * (x - prev) : x;
    return prev;
  });
}
// 標準化到 100 附近：100 + (x − 平均) ÷ 標準差（滾動 n 天）
const zscore100 = (series, n) => {
  const m = rolling(series, n, mean);
  const s = rolling(series, n, (w) => sd(w));
  return series.map((x, i) => (Number.isFinite(m[i]) && s[i] > 0 ? 100 + (x - m[i]) / s[i] : NaN));
};

// JdK RS-Ratio／RS-Momentum（說明見 docs/history-data.md）：idx、benchIdx 都是第一天＝100 的指數，對齊同一組日期
export function jdkRrg(idx, benchIdx, P = PARAMS) {
  const rs = idx.map((x, t) => (100 * x) / benchIdx[t]);
  const ratioRaw = zscore100(rs, P.rsWindow);
  const roc = ratioRaw.map((x, t) => (t >= P.rsMomLag && Number.isFinite(ratioRaw[t - P.rsMomLag]) ? (100 * x) / ratioRaw[t - P.rsMomLag] : NaN));
  const momRaw = zscore100(roc, P.rsWindow);
  return { ratio: ema(ratioRaw, P.rsSmooth), mom: ema(momRaw, P.rsSmooth) };
}

export function streak(series) {
  let n = 0;
  for (let i = series.length - 1; i >= 0; i--) {
    const v = series[i];
    if (!Number.isFinite(v) || v === 0) break;
    if (n === 0) n = v > 0 ? 1 : -1;
    else if ((v > 0) === (n > 0)) n += n > 0 ? 1 : -1;
    else break;
  }
  return n;
}

function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const hash = (s) => [...s].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) | 0, 7);

// 把每檔的報酬序列轉成「單位長度、平均 0」的向量，兩兩內積就是相關係數
function unitize(rows) {
  return rows.map((r) => {
    const m = mean(r);
    const v = r.map((x) => x - m);
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
    return Float64Array.from(v, (x) => x / norm);
  });
}
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

function corrMatrix(units) {
  const n = units.length;
  const C = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    C[i * n + i] = 1;
    for (let j = i + 1; j < n; j++) C[i * n + j] = C[j * n + i] = dot(units[i], units[j]);
  }
  return C;
}

// 古典 MDS（距離 d = √(2(1−ρ))）：雙重置中後的相關矩陣取前 k 個特徵向量 × √特徵值
function classicalMds(C, n, k = 3, rand) {
  const B = Float64Array.from(C);
  const rowMean = new Float64Array(n);
  let grand = 0;
  for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j < n; j++) s += B[i * n + j]; rowMean[i] = s / n; grand += s; }
  grand /= n * n;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) B[i * n + j] += grand - rowMean[i] - rowMean[j];
  const coords = Array.from({ length: n }, () => new Array(k).fill(0));
  const eig = [];
  const vecs = [];
  for (let c = 0; c < k; c++) {
    let v = Float64Array.from({ length: n }, () => rand() - 0.5);
    let lambda = 0;
    for (let it = 0; it < 300; it++) {
      const w = new Float64Array(n);
      for (let i = 0; i < n; i++) { let s = 0; const o = i * n; for (let j = 0; j < n; j++) s += B[o + j] * v[j]; w[i] = s; }
      for (const u of vecs) { const p = dot(w, u); for (let i = 0; i < n; i++) w[i] -= p * u[i]; } // 去掉已找到的方向
      const norm = Math.sqrt(dot(w, w)) || 1;
      lambda = dot(v, w);
      const nv = w.map((x) => x / norm);
      const diff = Math.abs(1 - Math.abs(dot(nv, v)));
      v = nv;
      if (diff < 1e-10) break;
    }
    vecs.push(v);
    eig.push(lambda);
    const s = Math.sqrt(Math.max(lambda, 0));
    for (let i = 0; i < n; i++) coords[i][c] = v[i] * s;
  }
  return { coords, eig };
}

// 球面 k-means：向量都是單位長度，用內積（＝相關係數）找最近的中心；k-means++ 初始化、固定亂數種子
function sphericalKmeans(units, k, rand, iters = 40) {
  const n = units.length;
  const dim = units[0].length;
  const centers = [units[Math.floor(rand() * n)]];
  while (centers.length < k) {
    const d2 = units.map((u) => Math.min(...centers.map((c) => 1 - dot(u, c))));
    const total = d2.reduce((s, x) => s + Math.max(x, 0), 0);
    let r = rand() * total, pick = 0;
    for (; pick < n - 1; pick++) { r -= Math.max(d2[pick], 0); if (r <= 0) break; }
    centers.push(units[pick]);
  }
  let assign = new Int32Array(n).fill(-1);
  for (let it = 0; it < iters; it++) {
    let changed = 0;
    for (let i = 0; i < n; i++) {
      let best = 0, bv = -Infinity;
      for (let c = 0; c < centers.length; c++) { const v = dot(units[i], centers[c]); if (v > bv) { bv = v; best = c; } }
      if (assign[i] !== best) { assign[i] = best; changed++; }
    }
    for (let c = 0; c < centers.length; c++) {
      const s = new Float64Array(dim);
      let cnt = 0;
      for (let i = 0; i < n; i++) if (assign[i] === c) { cnt++; for (let d = 0; d < dim; d++) s[d] += units[i][d]; }
      if (!cnt) continue;
      const norm = Math.sqrt(dot(s, s)) || 1;
      centers[c] = s.map((x) => x / norm);
    }
    if (!changed) break;
  }
  return assign;
}

// ---------- 衍生資料 ----------
export async function loadRecentDays(n = PARAMS.days) {
  const list = (await listDays()).slice(-n);
  return (await Promise.all(list.map(readDay))).filter(Boolean);
}

export function computeDerived(dayRecs, ind = {}) {
  const P = PARAMS;
  const dates = dayRecs.map((d) => d.date);
  const L = dates.length;
  if (L < 2) return null;

  // 每檔的逐日序列
  const S = new Map();
  dayRecs.forEach((day, t) => {
    for (const r of day.rows) {
      const [id, name, mkt, close, chg, vol, val, f, tr, dl] = r;
      let s = S.get(id);
      if (!s) {
        s = { id, name, mkt, close: new Array(L).fill(NaN), chg: new Array(L).fill(null), vol: new Array(L).fill(NaN), val: new Array(L).fill(NaN), f: new Array(L).fill(NaN), t: new Array(L).fill(NaN), d: new Array(L).fill(NaN) };
        S.set(id, s);
      }
      s.name = name; s.mkt = mkt;
      s.close[t] = close; s.chg[t] = chg; s.vol[t] = vol; s.val[t] = val; s.f[t] = f; s.t[t] = tr; s.d[t] = dl;
    }
  });
  // 日報酬（%）：優先用官方漲跌（已處理除權息），沒有的話用前一個交易日收盤
  for (const s of S.values()) {
    s.ret = s.close.map((c, t) => {
      if (!Number.isFinite(c)) return NaN;
      const chg = s.chg[t];
      if (chg != null && Number.isFinite(chg) && c - chg > 0) return (chg / (c - chg)) * 100;
      const p = t > 0 ? s.close[t - 1] : NaN;
      return Number.isFinite(p) && p > 0 ? (c / p - 1) * 100 : NaN;
    });
  }
  const last = L - 1;
  const sumLast = (arr, n, fn = (x) => x) => { let s = 0; for (let t = Math.max(0, L - n); t < L; t++) if (Number.isFinite(arr[t])) s += fn(arr[t], t); return s; };
  const avgPrev = (arr, n) => { const w = arr.slice(Math.max(0, last - n), last).filter(Number.isFinite); return w.length ? mean(w) : NaN; };

  // ---- 每檔 ----
  const stockRows = [];
  const liquid = [];
  for (const s of S.values()) {
    if (!Number.isFinite(s.close[last])) continue; // 今天沒成交的不列
    const avgVal20 = (() => { const w = s.val.slice(-20).filter(Number.isFinite); return w.length ? mean(w) : 0; })();
    const volRatio = s.vol[last] / avgPrev(s.vol, P.volRatioDays);
    const amt = (arr, n) => sumLast(arr, n, (x, t) => x * (Number.isFinite(s.close[t]) ? s.close[t] : s.close[last]));
    const row = {
      id: s.id, name: s.name, mkt: s.mkt, ind: ind[s.id] ?? '其他',
      close: s.close[last], pct: r2(s.ret[last]), val: s.val[last], avgVal20: Math.round(avgVal20),
      volRatio: r2(volRatio),
      foreignStreak: streak(s.f), trustStreak: streak(s.t),
      foreign5: Math.round(amt(s.f, 5)), foreign20: Math.round(amt(s.f, 20)),
      trust5: Math.round(amt(s.t, 5)), trust20: Math.round(amt(s.t, 20)),
      foreignToday: Math.round((s.f[last] || 0) * s.close[last]),
    };
    stockRows.push(row);
    const window = s.ret.slice(-P.retLen);
    const have = window.filter(Number.isFinite).length;
    if (L >= P.retLen && avgVal20 > P.liquidValue && have >= P.liquidMinDays) liquid.push({ s, row, r: window.map((x) => (Number.isFinite(x) ? x : 0)) });
  }
  stockRows.sort((a, b) => b.val - a.val);

  // ---- 產業指數與 JdK RRG ----
  const bench = dayRecs.map((d) => d.taiex ?? NaN);
  const benchIdx = bench.map((b) => (b / bench[0]) * 100);
  const groups = new Map();
  for (const s of S.values()) {
    const name = ind[s.id] ?? '其他';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(s);
  }
  const industries = [];
  for (const [name, members] of groups) {
    if (name === '其他' || members.length < P.industryMinCount) continue;
    const idx = [];
    let level = 100;
    for (let t = 0; t < L; t++) {
      if (t > 0) {
        let w = 0, sum = 0;
        for (const s of members) if (Number.isFinite(s.ret[t]) && s.val[t] > 0) { w += s.val[t]; sum += s.ret[t] * s.val[t]; }
        if (w > 0) level *= 1 + sum / w / 100;
      }
      idx.push(level);
    }
    const { ratio, mom } = jdkRrg(idx, benchIdx, P);
    const trail = [];
    for (let t = Math.max(0, L - P.trailDays); t < L; t++) if (Number.isFinite(ratio[t]) && Number.isFinite(mom[t])) trail.push({ date: dates[t], x: r2(ratio[t], 3), y: r2(mom[t], 3) });
    const x = ratio[last], y = mom[last];
    const quadrant = !Number.isFinite(x) || !Number.isFinite(y) ? null : x >= 100 ? (y >= 100 ? 'leading' : 'weakening') : y >= 100 ? 'improving' : 'lagging';
    const todayVal = members.reduce((a, s) => a + (s.val[last] || 0), 0);
    industries.push({
      name, count: members.filter((s) => Number.isFinite(s.close[last])).length, value: todayVal,
      pct: r2(idx[last] / idx[last - 1] * 100 - 100), pct20: r2(idx[last] / idx[Math.max(0, last - 20)] * 100 - 100),
      index: idx.map((v) => r2(v, 2)), rsRatio: r2(x, 3), rsMomentum: r2(y, 3), quadrant, trail,
    });
  }
  industries.sort((a, b) => b.value - a.value);

  // ---- 個股 RRG（輪動圖點進某個類股時，畫成分股各自的位置與軌跡）----
  // 個股指數＝每天的報酬連乘（沒成交的日子當作 0%），其餘和產業完全相同。
  // 格式：data[id] ＝ [x, y, x, y, …]，對齊 stockRrg.dates（最近 trailDays 天，舊到新），算不出來的是 null
  const rrgDates = dates.slice(-P.trailDays);
  const stockRrg = { dates: rrgDates, data: {} };
  if (L > P.rsWindow * 2 + P.rsSmooth) {
    for (const row of stockRows) {
      if (row.avgVal20 < P.stockRrgMinValue) continue;
      const s = S.get(row.id);
      const idx = [];
      let level = 100;
      for (let t = 0; t < L; t++) { if (t > 0 && Number.isFinite(s.ret[t])) level *= 1 + s.ret[t] / 100; idx.push(level); }
      const { ratio, mom } = jdkRrg(idx, benchIdx, P);
      const xy = [];
      for (let t = L - rrgDates.length; t < L; t++) xy.push(r2(ratio[t]), r2(mom[t]));
      if (xy[xy.length - 1] != null && xy[xy.length - 2] != null) stockRrg.data[row.id] = xy;
    }
  }

  // ---- 相關性、3D 座標、分群、脫隊 ----
  let corr = null;
  if (liquid.length >= 20) {
    const rand = mulberry32(hash(dates[last]));
    const n = liquid.length;
    const units = unitize(liquid.map((x) => x.r));
    const C = corrMatrix(units);
    // 市場報酬（流動股等權平均）；每檔扣掉 β × 市場 得到殘差，分群與座標用殘差，才看得出產業之間的差別
    const T = P.retLen;
    const mkt = Array.from({ length: T }, (_, t) => mean(liquid.map((x) => x.r[t])));
    const mm = mean(mkt);
    const mvar = mkt.reduce((s, x) => s + (x - mm) ** 2, 0);
    const resid = liquid.map((x) => {
      const m = mean(x.r);
      const beta = mkt.reduce((s, v, t) => s + (v - mm) * (x.r[t] - m), 0) / mvar;
      x.beta = beta;
      return x.r.map((v, t) => v - beta * mkt[t]);
    });
    const runits = unitize(resid);
    const RC = corrMatrix(runits);
    const { coords, eig } = classicalMds(RC, n, 3, rand);
    const maxAbs = Math.max(...coords.flat().map(Math.abs)) || 1;
    const assign = sphericalKmeans(runits, Math.min(P.clusters, Math.floor(n / 5)), rand);

    // 分群編號依大小重排，名稱用群內最多的產業
    const byC = new Map();
    for (let i = 0; i < n; i++) { if (!byC.has(assign[i])) byC.set(assign[i], []); byC.get(assign[i]).push(i); }
    const ordered = [...byC.values()].sort((a, b) => b.length - a.length);
    const clusterOf = new Int32Array(n);
    const clusters = ordered.map((members, cid) => {
      for (const i of members) clusterOf[i] = cid;
      const cnt = {};
      for (const i of members) cnt[liquid[i].row.ind] = (cnt[liquid[i].row.ind] ?? 0) + 1;
      const top = Object.entries(cnt).sort((a, b) => b[1] - a[1]);
      const today = members.map((i) => liquid[i].row.pct).filter(Number.isFinite);
      let inner = 0, pairs = 0;
      for (const i of members) for (const j of members) if (i < j) { inner += C[i * n + j]; pairs++; }
      const centroid = [0, 1, 2].map((d) => r2(mean(members.map((i) => coords[i][d] / maxAbs)), 4));
      return {
        id: cid, label: top[0][0], labelShare: r2(top[0][1] / members.length), industries: top.slice(0, 4).map(([k, v]) => [k, v]),
        size: members.length, avgCorr: r2(pairs ? inner / pairs : 1, 3),
        todayMean: r2(mean(today)), todaySd: r2(today.length > 1 ? sd(today) : 0), centroid,
        members: members.slice().sort((a, b) => liquid[b].row.val - liquid[a].row.val).map((i) => liquid[i].s.id),
      };
    });

    const nodes = liquid.map((x, i) => {
      const top = [];
      for (let j = 0; j < n; j++) if (j !== i) top.push([j, C[i * n + j]]);
      top.sort((a, b) => b[1] - a[1]);
      return {
        id: x.s.id, cluster: clusterOf[i], xyz: coords[i].map((v) => r2(v / maxAbs, 4)),
        beta: r2(x.beta), top: top.slice(0, P.topCorr).map(([j, v]) => [liquid[j].s.id, r2(v, 3)]),
      };
    });

    const outliers = [];
    const rowOf = new Map(liquid.map((x) => [x.s.id, x.row]));
    for (const c of clusters) {
      if (c.size < P.outlierMinCluster || !(c.todaySd > 0) || Math.abs(c.todayMean) < P.outlierClusterMove) continue;
      for (const id of c.members) {
        const row = rowOf.get(id);
        if (!Number.isFinite(row.pct)) continue;
        const z = (row.pct - c.todayMean) / c.todaySd;
        if (Math.sign(row.pct) === -Math.sign(c.todayMean) && row.pct !== 0 && Math.abs(z) >= P.outlierZ) {
          outliers.push({ id, name: row.name, ind: row.ind, cluster: c.id, clusterLabel: c.label, pct: row.pct, clusterMean: c.todayMean, z: r2(z), direction: c.todayMean > 0 ? 'down-in-up' : 'up-in-down' });
        }
      }
    }
    outliers.sort((a, b) => Math.abs(b.z) - Math.abs(a.z));

    corr = { n, eigen: eig.map((v) => r2(v, 3)), clusters, nodes, outliers };
  }

  // 流動股的 60 日報酬（單位：0.01%，整數）
  const retDates = dates.slice(-P.retLen);
  const returns = L >= P.retLen
    ? { dates: retDates, unit: '0.01%', series: Object.fromEntries(liquid.map((x) => [x.s.id, x.r.map((v) => Math.round(v * 100))])) }
    : null;

  return {
    v: 1,
    generatedAt: new Date().toISOString(),
    asOf: dates[last],
    dates,
    params: P,
    benchmark: { name: '發行量加權股價指數', close: bench.map((v) => r2(v, 2)) },
    stockFields: Object.keys(stockRows[0] ?? {}),
    stocks: stockRows.map((r) => Object.values(r)),
    liquidCount: liquid.length,
    returns,
    industries,
    stockRrg,
    corr,
  };
}

// ---------- 對外：本機 server 與靜態建置共用 ----------
let derived = null;      // { key, value }
let updating = null;
let lastUpdate = 0;
let lastSummary = null;

export async function buildHistory() {
  const recs = await loadRecentDays();
  if (!recs.length) return null;
  const ind = await loadIndustries().catch(() => ({}));
  const key = recs.map((r) => r.date).join() + '|' + Object.keys(ind).length;
  if (derived?.key === key) return derived.value;
  const value = computeDerived(recs, ind);
  derived = { key, value };
  return value;
}

// server 用：需要時在背景補資料（不卡住回應），先回傳目前已有的資料
export async function getHistory({ log = console.log, refreshMs = 30 * 60_000 } = {}) {
  if (!updating && Date.now() - lastUpdate > refreshMs) {
    lastUpdate = Date.now();
    updating = updateHistory({ log })
      .then((s) => { lastSummary = s; })
      .catch((e) => console.warn('[history]', e.message))
      .finally(() => { updating = null; });
  }
  const value = await buildHistory();
  const have = (await listDays()).length;
  return { ...(value ?? {}), status: { updating: Boolean(updating), days: have, target: PARAMS.days, ready: have >= PARAMS.retLen, lastUpdate: lastSummary } };
}
