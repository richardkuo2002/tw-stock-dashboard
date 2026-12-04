// 長期歷史資料（輪動回測用，規格見 docs/specs/rrg-backtest.md）：每天一個精簡檔案 data/history-long/YYYY-MM-DD.json。
//
// 和 lib/history.mjs（最近 70 天、給畫面用）分開：
//   - 每天只抓 2 個端點：證交所 MI_INDEX、櫃買行情（不抓法人），每個網站間隔至少 5 秒
//   - 只存回測要的欄位：id, mkt, open, close, chg, val；名稱另存 names.json（同一檔只留最新名稱）
//   - 另存加權指數與加權報酬指數（含息，回測的基準）
//   - 除權息參考價：證交所 TWT49U、櫃買 exDailyQ，每年各 1 次請求，存在 exrights/
//
// 斷點續抓：每天寫入成功才算完成，重跑只補缺的日期；只抓「今天以前」的日子（過去的資料不會再變，抓過就不重抓）。
// 被擋（非 JSON、HTTP 403/429）時整批停下，不重試轟炸，下次再接續。
import { mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  getJson, parseTwseQuotes, parseTpexQuotes, NoData, ID_RE, stats, writeAtomic, twToday, addDays, isWeekend,
} from './history.mjs';

export const LONG_DIR = new URL('../data/history-long/', import.meta.url).pathname;

export const LONG_PARAMS = {
  from: '2021-11-01',  // 5 年回測（2021-12 起）＋ 約 30 個交易日暖機
  gapMs: 5000,         // 同一個網站兩次請求的最小間隔（連續大量請求，比 history.mjs 的 3 秒保守）
  maxDays: 250,        // 一次最多補幾個交易日（約 22 分鐘）
  dayConcurrency: 2,   // 同時處理幾天（證交所、櫃買各一條佇列，2 天就能讓兩條都不閒著）
  blockedStop: 3,      // 這一批被擋幾次就停下
  exRightsTtlMs: 20 * 3600_000, // 今年的除權息表多久重抓一次（往年的抓過就不再抓）
};

export const LONG_FIELDS = ['id', 'mkt', 'open', 'close', 'chg', 'val'];

const roc = (s) => {
  // '112年03月16日'、'112/01/05' → '2023-03-16'
  const m = String(s).match(/(\d{2,3})\D+(\d{1,2})\D+(\d{1,2})/);
  return m ? `${+m[1] + 1911}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : null;
};
const num = (s) => {
  const n = parseFloat(String(s ?? '').replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : NaN;
};

async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; }
}

// ---------- 每日行情 ----------

// 把兩個市場的解析結果合成一天的精簡檔案內容；names 會被更新（id → 名稱）
export function buildLongDay(iso, tw, tp, names) {
  const rows = [];
  for (const r of [...tw.rows, ...(tp?.rows ?? [])]) {
    const [id, name, mkt, close, chg, , val, open] = r;
    if (names) names[id] = name;
    rows.push([id, mkt, Number.isFinite(open) ? open : null, close, chg, Number.isFinite(val) ? val : 0]);
  }
  return { v: 1, date: iso, taiex: tw.taiex, taiexTR: tw.taiexTR, fields: LONG_FIELDS, missing: tp ? [] : ['tpex'], rows };
}

// 抓一天：回傳 'saved' | 'closed'
async function fetchLongDay(iso, dir, names, gapMs) {
  const opt = { gapMs };
  let tw;
  try {
    tw = parseTwseQuotes(await getJson(`https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=${iso.replace(/-/g, '')}&type=ALLBUT0999&response=json`, opt), iso);
  } catch (e) {
    if (e instanceof NoData) return 'closed'; // 只抓過去的日子，證交所說沒資料就是休市
    throw e;
  }
  let tp = null;
  try {
    tp = parseTpexQuotes(await getJson(`https://www.tpex.org.tw/www/zh-tw/afterTrading/otc?date=${encodeURIComponent(iso.replace(/-/g, '/'))}&type=EW&response=json`, opt), iso);
  } catch (e) {
    if (!(e instanceof NoData)) throw e; // 網路錯誤：這天不寫檔，下次再補
  }
  await writeAtomic(join(dir, `${iso}.json`), buildLongDay(iso, tw, tp, names));
  return 'saved';
}

export async function listLongDays(dir = LONG_DIR) {
  try {
    return (await readdir(dir)).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).map((f) => f.slice(0, 10)).sort();
  } catch { return []; }
}

// 從 from 到昨天（台灣時間），還沒有檔案、也不是休市日的平日，由新到舊
export function pendingDates({ from, today, have, closed }) {
  const out = [];
  for (let d = addDays(today, -1); d >= from; d = addDays(d, -1)) {
    if (!isWeekend(d) && !closed.has(d) && !have.has(d)) out.push(d);
  }
  return out;
}

export async function updateHistoryLong({
  from = LONG_PARAMS.from, maxDays = LONG_PARAMS.maxDays, gapMs = LONG_PARAMS.gapMs, dir = LONG_DIR, log = () => {},
} = {}) {
  const t0 = Date.now();
  const req0 = stats.requests, blocked0 = stats.blocked;
  await mkdir(dir, { recursive: true });
  const closedFile = join(dir, 'closed.json'), namesFile = join(dir, 'names.json');
  const closed = new Set(await readJson(closedFile, []));
  const names = await readJson(namesFile, {});
  const have = new Set(await listLongDays(dir));
  const all = pendingDates({ from, today: twToday(), have, closed });
  const todo = all.slice(0, maxDays);
  const result = { saved: [], closed: [], failed: [], remaining: all.length, stopped: null };
  if (!todo.length) { log('長期歷史：沒有要補的日期'); return { ...result, ms: 0, requests: 0 }; }
  log(`長期歷史：已有 ${have.size} 天，待補 ${all.length} 天，這次補 ${todo.length} 天（${todo.at(-1)} ～ ${todo[0]}），每個網站間隔 ${gapMs / 1000} 秒`);

  const persist = async () => {
    await writeAtomic(closedFile, [...closed].sort());
    await writeAtomic(namesFile, names);
  };
  const queue = todo.slice();
  let done = 0;
  await Promise.all(Array.from({ length: LONG_PARAMS.dayConcurrency }, async () => {
    for (let d; !result.stopped && (d = queue.shift()); ) {
      try {
        const r = await fetchLongDay(d, dir, names, gapMs);
        result[r].push(d);
        if (r === 'closed') closed.add(d);
      } catch (e) {
        result.failed.push([d, e.message]);
        if (stats.blocked - blocked0 >= LONG_PARAMS.blockedStop) result.stopped = `被擋 ${stats.blocked - blocked0} 次，停在 ${d}`;
      }
      if (++done % 10 === 0) {
        await persist();
        const sec = (Date.now() - t0) / 1000;
        log(`長期歷史：${done}/${todo.length} 天（存 ${result.saved.length}、休市 ${result.closed.length}、失敗 ${result.failed.length}），` +
          `${sec.toFixed(0)} 秒，預估還要 ${Math.round((sec / done) * (todo.length - done) / 60)} 分鐘`);
      }
    }
  }));
  await persist();
  result.remaining = all.length - result.saved.length - result.closed.length;
  const summary = { ...result, ms: Date.now() - t0, requests: stats.requests - req0, blocked: stats.blocked - blocked0 };
  log(`長期歷史：新存 ${summary.saved.length} 天、休市 ${summary.closed.length} 天、失敗 ${summary.failed.length} 天，` +
    `請求 ${summary.requests} 次，耗時 ${(summary.ms / 60000).toFixed(1)} 分鐘，還剩 ${summary.remaining} 天` +
    (summary.stopped ? `；${summary.stopped}` : ''));
  for (const [d, m] of summary.failed.slice(0, 5)) log(`  失敗 ${d}：${m}`);
  return summary;
}

// ---------- 除權息參考價 ----------

// 證交所 TWT49U：[資料日期, 代號, 名稱, 除權息前收盤價, 除權息參考價, ...]
export function parseTwseExRights(j) {
  if (j.stat !== 'OK') throw new Error(`TWT49U：${j.stat}`);
  const t = j.tables?.[0] ?? j;
  return (t.data ?? []).flatMap((r) => {
    const date = roc(r[0]), id = String(r[1]).trim(), prev = num(r[3]), ref = num(r[4]);
    return date && ID_RE.test(id) && prev > 0 && ref > 0 ? [[date, id, prev, ref]] : [];
  });
}
// 櫃買 exDailyQ：[除權息日期, 代號, 名稱, 除權息前收盤價, 除權息參考價, ...]
export function parseTpexExRights(j) {
  const t = j.tables?.[0];
  if (!t) throw new Error('櫃買除權息：沒有表格');
  return (t.data ?? []).flatMap((r) => {
    const date = roc(r[0]), id = String(r[1]).trim(), prev = num(r[3]), ref = num(r[4]);
    return date && ID_RE.test(id) && prev > 0 && ref > 0 ? [[date, id, prev, ref]] : [];
  });
}

const EX_SOURCES = {
  twse: { parse: parseTwseExRights, url: (y) => `https://www.twse.com.tw/rwd/zh/exRight/TWT49U?startDate=${y}0101&endDate=${y}1231&response=json` },
  tpex: { parse: parseTpexExRights, url: (y) => `https://www.tpex.org.tw/www/zh-tw/bulletin/exDailyQ?startDate=${y}/01/01&endDate=${y}/12/31&response=json` },
};

// 每年、每個市場一個檔案 exrights/<market>-<year>.json：{ market, year, fetchedAt, complete, rows: [[date, id, prevClose, ref]] }
// 往年（complete）抓過就不再抓；今年超過 exRightsTtlMs 才重抓
export async function updateExRights({ from = LONG_PARAMS.from, gapMs = LONG_PARAMS.gapMs, dir = LONG_DIR, log = () => {} } = {}) {
  const exDir = join(dir, 'exrights');
  await mkdir(exDir, { recursive: true });
  const thisYear = +twToday().slice(0, 4);
  const out = { fetched: [], failed: [] };
  for (let y = +from.slice(0, 4); y <= thisYear; y++) {
    for (const [market, src] of Object.entries(EX_SOURCES)) {
      const file = join(exDir, `${market}-${y}.json`);
      const old = await readJson(file, null);
      if (old && (old.complete || Date.now() - old.fetchedAt < LONG_PARAMS.exRightsTtlMs)) continue;
      try {
        const rows = src.parse(await getJson(src.url(y), { gapMs }));
        await writeAtomic(file, { market, year: y, fetchedAt: Date.now(), complete: y < thisYear, rows });
        out.fetched.push(`${market}-${y}（${rows.length} 筆）`);
      } catch (e) {
        out.failed.push([`${market}-${y}`, e.message]);
      }
    }
  }
  if (out.fetched.length || out.failed.length) log(`除權息參考價：更新 ${out.fetched.join('、') || '無'}${out.failed.length ? `；失敗 ${out.failed.map((f) => f[0]).join('、')}` : ''}`);
  return out;
}

// Map：`${date} ${id}` → 除權息參考價
export async function loadExRights(dir = LONG_DIR) {
  const exDir = join(dir, 'exrights');
  const map = new Map();
  let files = [];
  try { files = (await readdir(exDir)).filter((f) => f.endsWith('.json')); } catch {}
  for (const f of files) {
    const j = await readJson(join(exDir, f), null);
    for (const [date, id, , ref] of j?.rows ?? []) map.set(`${date} ${id}`, ref);
  }
  return map;
}

// ---------- 讀取與日報酬 ----------

export async function loadLongDays({ dir = LONG_DIR, from, to } = {}) {
  const list = (await listLongDays(dir)).filter((d) => (!from || d >= from) && (!to || d <= to));
  return (await Promise.all(list.map((d) => readJson(join(dir, `${d}.json`), null)))).filter(Boolean);
}

export const MAX_DAILY_MOVE = 11; // 台股漲跌幅限制 10%；超過 11% 多半是減資、恢復交易、新上市前幾天，不當成報酬

// 含息日報酬（%）：
//   有官方漲跌 → 漲跌 ÷（收盤 − 漲跌）
//   除權息日（漲跌是 X／除息）→ 收盤 ÷ 除權息參考價 − 1（含息；查不到參考價才退回用前一天收盤，等於不含息）
//   其他沒有漲跌的日子 → 收盤 ÷ 前一個有成交日的收盤 − 1
// |報酬| > MAX_DAILY_MOVE 的視為無效（NaN），不計入產業指數。
export function dailyReturn({ close, chg, prevClose, exRef }) {
  if (!Number.isFinite(close) || close <= 0) return NaN;
  let r;
  if (chg != null && Number.isFinite(chg) && close - chg > 0) r = (chg / (close - chg)) * 100;
  else if (exRef > 0) r = (close / exRef - 1) * 100;
  else if (prevClose > 0) r = (close / prevClose - 1) * 100;
  else return NaN;
  return Math.abs(r) > MAX_DAILY_MOVE ? NaN : r;
}

// ---------- 狀態 ----------

export async function longStatus({ dir = LONG_DIR, from = LONG_PARAMS.from } = {}) {
  const days = await listLongDays(dir);
  const closed = new Set(await readJson(join(dir, 'closed.json'), []));
  let bytes = 0;
  for (const d of days) bytes += (await stat(join(dir, `${d}.json`)).catch(() => ({ size: 0 }))).size;
  const pending = pendingDates({ from, today: twToday(), have: new Set(days), closed });
  const missingTpex = [];
  for (const d of days) {
    const j = await readJson(join(dir, `${d}.json`), null);
    if (j?.missing?.length) missingTpex.push(d);
  }
  let ex = [];
  try { ex = (await readdir(join(dir, 'exrights'))).filter((f) => f.endsWith('.json')).sort(); } catch {}
  return { days: days.length, first: days[0] ?? null, last: days.at(-1) ?? null, closed: closed.size, pending: pending.length, mb: +(bytes / 1048576).toFixed(1), missingTpex, exRights: ex };
}
