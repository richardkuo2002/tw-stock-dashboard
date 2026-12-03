// 從本機儀表板寫入持股檔：只有兩個動作，而且只在使用者按下「儲存」或在確認框按「確定」時才會呼叫。
//   POST /api/broker-sources/<id>/cost   填寫或修改某一檔的成本基準（可以分好幾批），寫 portfolio.<id>-cost.json
//   POST /api/broker-sources/<id>/adopt  重複的那檔改用券商資料：從 portfolio.json 移除，各批紀錄逐筆搬進成本基準檔
//
// 防護（和 /api/broker-sources/<id>/sync 相同，再加上內容驗證）：
//   - Host 必須是 localhost（擋 DNS rebinding）、只接受 POST、要帶 X-TW-Deck: 1、Origin 有帶時必須是本機
//   - Content-Type 必須是 application/json，請求內容最多 8 KB，欄位逐一驗證，多的欄位直接拒絕
//   - <id> 必須是 broker-sources.json 裡啟用的來源；股票代號必須在那個來源目前的庫存裡
//   - 寫檔前先把原檔複製成 .bak，再用「先寫暫存檔再改名」的方式寫入；同一時間只處理一個寫入
//
// 隱私：只有 server.mjs 會載入這個模組；scripts/build-static.mjs 不會（test/static-guard.test.mjs 會檢查）。
import { copyFile, readFile } from 'node:fs/promises';
import { costFile, dataDir, loadSourcesConfig, readCache, sourcesConfigPath, writeJsonAtomic } from './broker-sources.mjs';
import { displayPath, portfolioPath, validatePortfolio, PortfolioError } from './portfolio.mjs';

export const MAX_BODY = 8192;
export const MAX_LOTS = 50;
const ID_RE = /^\d{4,6}[A-Z]?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const LOCAL_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

export class EditError extends Error {
  constructor(status, message, details = []) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export const isLocalHost = (req) => LOCAL_HOSTS.includes((req.headers.host ?? '').replace(/:\d+$/, ''));

// 會改變狀態的本機 API 共用的檢查；不合格時丟 EditError
export function checkLocalPost(req) {
  if (!isLocalHost(req)) throw new EditError(403, '只開放本機（localhost）');
  if (req.method !== 'POST') throw new EditError(405, '只接受 POST');
  const origin = req.headers.origin;
  if (origin && !LOCAL_ORIGIN_RE.test(origin)) throw new EditError(403, '只開放本機網頁操作');
  if (req.headers['x-tw-deck'] !== '1') throw new EditError(403, '缺少 X-TW-Deck 標頭');
}

export function readJsonBody(req, max = MAX_BODY) {
  const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') return Promise.reject(new EditError(415, '內容格式要是 application/json'));
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > max) return Promise.reject(new EditError(413, `請求內容太大（上限 ${max} 位元組）`));
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const fail = (e) => { if (!done) { done = true; reject(e); } };
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { fail(new EditError(413, `請求內容太大（上限 ${max} 位元組）`)); req.resume(); return; }
      if (!done) chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new EditError(400, '請求內容不是正確的 JSON'));
      }
    });
    req.on('error', () => fail(new EditError(400, '請求內容讀取失敗')));
  });
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
export const validDate = (s) => typeof s === 'string' && DATE_RE.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z'))
  && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
export const taipeiToday = (ms = Date.now()) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
const roundCost = (v) => Math.round(v * 10000) / 10000;

function stockId(v, errors) {
  if (typeof v !== 'string' || !ID_RE.test(v.trim().toUpperCase())) {
    errors.push('股票代號要是 4～6 位數字，可以有一個英文字尾（例如 "2330"、"00632R"）');
    return null;
  }
  return v.trim().toUpperCase();
}

// 成本基準的輸入：{ id, lots: [{ date, shares, cost }, ...] }，每一批代表一次買進，三個欄位都要有，不接受其他欄位
export function validateCostInput(body, { today = taipeiToday() } = {}) {
  const errors = [];
  if (!isObj(body)) throw new EditError(400, '請求內容要是物件，例如 { "id": "2330", "lots": [{ "date": "2026-12-01", "shares": 1000, "cost": 600 }] }');
  for (const k of Object.keys(body)) if (!['id', 'lots'].includes(k)) errors.push(`不認得「${k}」這個欄位，只能用 id、lots`);
  const id = stockId(body.id, errors);
  const lots = [];
  if (!Array.isArray(body.lots) || !body.lots.length) errors.push('至少要有一批（日期、股數、每股成本）');
  else if (body.lots.length > MAX_LOTS) errors.push(`一檔最多 ${MAX_LOTS} 批`);
  else body.lots.forEach((l, i) => {
    const at = `第 ${i + 1} 批`;
    if (!isObj(l)) return errors.push(`${at}：要是物件`);
    const before = errors.length;
    for (const k of Object.keys(l)) if (!['date', 'shares', 'cost'].includes(k)) errors.push(`${at}：不認得「${k}」這個欄位，只能用 date、shares、cost`);
    if (!Number.isInteger(l.shares) || l.shares <= 0 || l.shares > 1e9) errors.push(`${at}：股數要是正整數（單位是「股」，1 張 = 1000 股）`);
    if (typeof l.cost !== 'number' || !Number.isFinite(l.cost) || l.cost <= 0 || l.cost > 1e7) errors.push(`${at}：每股成本要是大於 0 的數字`);
    if (!validDate(l.date)) errors.push(`${at}：日期一定要填，格式是 YYYY-MM-DD，例如 2026-12-01`);
    else if (l.date > today) errors.push(`${at}：日期不能晚於今天`);
    if (errors.length === before) lots.push({ date: l.date, shares: l.shares, cost: roundCost(l.cost) });
  });
  if (errors.length) throw new EditError(400, '輸入內容有誤', errors);
  lots.sort((a, b) => a.date.localeCompare(b.date));
  return { id, lots };
}

export function validateAdoptInput(body) {
  const errors = [];
  if (!isObj(body)) throw new EditError(400, '請求內容要是物件，例如 { "id": "2330" }');
  for (const k of Object.keys(body)) if (k !== 'id') errors.push(`不認得「${k}」這個欄位，只能用 id`);
  const id = stockId(body.id, errors);
  if (errors.length) throw new EditError(400, '輸入內容有誤', errors);
  return { id };
}

// 讀原始 JSON（保留每筆原本的欄位），並用 validatePortfolio 確認格式正確；格式有錯就不寫，免得蓋掉使用者的資料
async function readRecords(file, { missingOk }) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT' && missingOk) return { shape: 'array', records: [], exists: false };
    if (e.code === 'ENOENT') throw new EditError(404, `找不到 ${displayPath(file)}`);
    throw new EditError(500, `讀不到 ${displayPath(file)}：${e.message}`);
  }
  let data;
  try {
    data = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    throw new EditError(409, `${displayPath(file)} 不是正確的 JSON，請先手動修正再儲存（這次沒有改任何檔案）`);
  }
  try {
    validatePortfolio(data, displayPath(file));
  } catch (e) {
    if (!(e instanceof PortfolioError)) throw e;
    throw new EditError(409, `${displayPath(file)} 格式有誤，請先手動修正再儲存（這次沒有改任何檔案）`, e.details);
  }
  if (Array.isArray(data)) return { shape: 'array', records: data, exists: true };
  return { shape: 'object', data, records: data.holdings, exists: true };
}

const recId = (r) => String(r?.id ?? '').trim().toUpperCase();
const pack = (src, records) => (src.shape === 'object' ? { ...src.data, holdings: records } : records);

export const backupPath = (file) => `${file}.bak`;
async function backupAndWrite(file, src, records) {
  if (src.exists) await copyFile(file, backupPath(file));
  await writeJsonAtomic(file, pack(src, records));
}

// 同一時間只處理一個寫入，避免兩個請求同時讀改寫同一個檔案
let queue = Promise.resolve();
const serial = (fn) => {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
};

async function findSource(sourceId, configFile) {
  const cfg = await loadSourcesConfig(configFile);
  const src = cfg?.sources.find((x) => x.id === sourceId && x.enabled);
  if (!src) throw new EditError(404, '沒有這個同步來源');
  return src;
}

async function positionOf(src, id, dir) {
  const cache = await readCache(src.id, dir);
  const pos = cache?.state?.positions?.find((p) => p.id === id);
  if (!pos) throw new EditError(409, `${src.label}目前的庫存裡沒有 ${id}，不能寫成本基準`);
  return pos;
}

// 各批加總和來源股數比對：對得上才有平均成本（對不上時存了也只會繼續標「成本待確認」）
export function summarizeLots(lots, sourceShares) {
  const shares = lots.reduce((s, l) => s + l.shares, 0);
  const diff = shares - sourceShares;
  const avgCost = diff === 0 && shares > 0 ? roundCost(lots.reduce((s, l) => s + l.shares * l.cost, 0) / shares) : null;
  return { shares, sourceShares, diff, avgCost };
}

// 把成本基準檔裡這檔的所有紀錄換成這次送來的各批
export function saveCost(sourceId, input, { dir = dataDir(), configFile = sourcesConfigPath(), today = taipeiToday() } = {}) {
  return serial(async () => {
    const src = await findSource(sourceId, configFile);
    const { id, lots } = validateCostInput(input, { today });
    const pos = await positionOf(src, id, dir);
    const file = costFile(src.id, dir);
    const cur = await readRecords(file, { missingOk: true });
    const old = cur.records.filter((r) => recId(r) === id);
    const name = old.find((r) => typeof r.name === 'string' && r.name)?.name;
    const entries = lots.map((l) => ({ id, shares: l.shares, cost: l.cost, date: l.date, ...(name ? { name } : {}), note: '從儀表板填寫' }));
    await backupAndWrite(file, cur, [...cur.records.filter((r) => recId(r) !== id), ...entries]);
    return { ok: true, id, file: displayPath(file), lots: lots.length, replaced: old.length, backup: cur.exists, ...summarizeLots(lots, pos.shares) };
  });
}

// 重複的那檔改用券商資料：portfolio.json 移除這檔，各批紀錄照原本的日期、股數、成本逐筆搬進成本基準檔（沒填日期的用今天）
export function adoptBroker(sourceId, input, {
  dir = dataDir(), configFile = sourcesConfigPath(), manualFile = portfolioPath(), today = taipeiToday(),
} = {}) {
  return serial(async () => {
    const src = await findSource(sourceId, configFile);
    const { id } = validateAdoptInput(input);
    const pos = await positionOf(src, id, dir);
    const manual = await readRecords(manualFile, { missingOk: false });
    const mine = manual.records.filter((r) => recId(r) === id);
    if (!mine.length) throw new EditError(409, `${displayPath(manualFile)} 裡沒有 ${id}`);
    const lots = validatePortfolio(mine, displayPath(manualFile));
    const name = lots.find((l) => l.name)?.name;
    const file = costFile(src.id, dir);
    const cost = await readRecords(file, { missingOk: true });
    const replaced = cost.records.filter((r) => recId(r) === id).length;
    const moved = lots.map((l) => ({
      id, shares: l.shares, cost: l.cost, date: l.date ?? today, ...(name ? { name } : {}),
      note: [`從 ${displayPath(manualFile)} 搬過來${l.date ? '' : '（原本沒填日期，用搬移當天）'}`, l.note].filter(Boolean).join('；'),
    }));
    // 先寫成本基準檔，再改 portfolio.json：中途失敗最多變成兩邊都有（畫面會再提示重複），不會兩邊都沒有
    await backupAndWrite(file, cost, [...cost.records.filter((r) => recId(r) !== id), ...moved]);
    await backupAndWrite(manualFile, manual, manual.records.filter((r) => recId(r) !== id));
    return {
      ok: true, id, lots: moved.map(({ shares, cost: c, date }) => ({ date, shares, cost: c })), replaced,
      files: [displayPath(manualFile), displayPath(file)], ...summarizeLots(moved, pos.shares),
    };
  });
}

const send = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

// server.mjs 用：處理 /api/broker-sources/<id>/cost 與 /adopt；不是這兩個路徑時回傳 false
export async function handleEditApi(req, res, pathname, opts = {}) {
  const m = pathname.match(/^\/api\/broker-sources\/([a-z0-9-]{1,32})\/(cost|adopt)$/);
  if (!m) return false;
  try {
    checkLocalPost(req);
    const body = await readJsonBody(req);
    const r = m[2] === 'cost' ? await saveCost(m[1], body, opts) : await adoptBroker(m[1], body, opts);
    send(res, 200, r);
  } catch (e) {
    if (!(e instanceof EditError)) {
      console.error('[portfolio-edit]', e);
      send(res, 500, { error: `寫入失敗：${e.message}` });
    } else {
      if (e.status === 405) res.setHeader('Allow', 'POST');
      send(res, e.status, { error: e.message, details: e.details });
    }
    // 內容還沒讀完就回錯誤時，把剩下的丟掉
    if (!req.complete) req.resume();
  }
  return true;
}
