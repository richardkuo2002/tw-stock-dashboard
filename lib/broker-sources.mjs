// 券商同步接口：依本機的 broker-sources.json 取得各來源的持股 JSON（通用格式 schema 1），
// 驗證、快取在本機，失敗時保留上一次成功的資料並帶狀態。格式說明見 docs/broker-sync.md。
//
// 隱私：
//   - broker-sources.json 與快取 portfolio.source-<id>.json 都只在這台電腦（.gitignore）。
//   - 只支援兩種取得方式：ssh（受限金鑰，不傳任何遠端指令）與 file（讀本機檔案）。
//     刻意不支援「執行任意本機指令」和「抓任意網址」。
//   - 驗證時只留下認得的欄位，其他欄位（例如帳號）直接丟掉，不顯示也不儲存。
//   - 只有 server.mjs 會載入這個模組；scripts/build-static.mjs 不會。
import { execFile } from 'node:child_process';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

const ROOT = new URL('../', import.meta.url).pathname;
const MAX_BYTES = 2 * 1024 * 1024;

export const SCHEMA = 1;
export const SOURCE_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
export const STOCK_ID_RE = /^\d{4,6}[A-Z]?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// ISO 8601，必須有時區（Z 或 +08:00）
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,252})$/; // 不能以 - 開頭，避免被當成 ssh 參數
const USER_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;
const STATUSES = new Set(['ok', 'error', 'disabled', 'blocked']);
const ERROR_KINDS = new Set(['network', 'auth', 'config', 'permission', 'internal']);

export const dataDir = () => process.env.BROKER_DATA_DIR || ROOT;
export function sourcesConfigPath() {
  const f = process.env.BROKER_SOURCES_FILE;
  if (!f) return join(ROOT, 'broker-sources.json');
  return isAbsolute(f) ? f : join(ROOT, f);
}
export const cacheFile = (id, dir = dataDir()) => join(dir, `portfolio.source-${id}.json`);
export const costFile = (id, dir = dataDir()) => join(dir, `portfolio.${id}-cost.json`);
export const ledgerFile = (id, dir = dataDir()) => join(dir, `portfolio.${id}-ledger.json`);

const expandHome = (p) => (p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : undefined);
const intIn = (v, lo, hi, dflt) => (Number.isInteger(v) && v >= lo && v <= hi ? v : dflt);

// ---------- 設定檔 ----------

function validateSsh(f, at, errors, { trigger = false } = {}) {
  const out = { type: 'ssh' };
  if (!trigger) {
    if (!Array.isArray(f.hosts) || !f.hosts.length || f.hosts.length > 4) errors.push(`${at}.hosts：要是 1～4 個主機名稱的陣列`);
    else if (!f.hosts.every((h) => typeof h === 'string' && HOST_RE.test(h))) errors.push(`${at}.hosts：主機名稱只能有英數字、點和 -，而且不能以 - 開頭`);
    else out.hosts = [...f.hosts];
    if (f.user !== undefined) {
      if (typeof f.user !== 'string' || !USER_RE.test(f.user)) errors.push(`${at}.user：使用者名稱只能有英數字、點、底線和 -`);
      else out.user = f.user;
    }
    if (f.port !== undefined) {
      if (!Number.isInteger(f.port) || f.port < 1 || f.port > 65535) errors.push(`${at}.port：要是 1～65535 的整數`);
      else out.port = f.port;
    }
    out.timeoutSec = intIn(f.timeoutSec, 1, 60, 10);
  }
  if (typeof f.identityFile !== 'string' || !f.identityFile.trim()) errors.push(`${at}.identityFile：要填受限金鑰的路徑，例如 "~/.ssh/mybroker_pull"`);
  else out.identityFile = expandHome(f.identityFile.trim());
  for (const k of Object.keys(f)) {
    const allowed = trigger ? ['type', 'identityFile', 'cooldownSec', 'waitSec'] : ['type', 'hosts', 'user', 'port', 'identityFile', 'timeoutSec'];
    if (!allowed.includes(k)) errors.push(`${at}.${k}：不認得這個欄位（${trigger ? 'trigger' : 'ssh'} 只能用 ${allowed.join('、')}）`);
  }
  return out;
}

export function validateSourcesConfig(data) {
  const errors = [];
  const list = isObj(data) && Array.isArray(data.sources) ? data.sources : null;
  if (!list) return { sources: [], errors: ['最外層要是 { "sources": [ ... ] }'] };
  const sources = [];
  const seen = new Set();
  list.forEach((s, i) => {
    const at = `sources[${i}]`;
    const before = errors.length;
    if (!isObj(s)) return errors.push(`${at}：要是物件`);
    if (typeof s.id !== 'string' || !SOURCE_ID_RE.test(s.id)) errors.push(`${at}.id：只能用小寫英數字和 -（例如 "mybroker"）`);
    else if (seen.has(s.id)) errors.push(`${at}.id：「${s.id}」重複了`);
    else seen.add(s.id);
    const label = str(s.label, 20) || '券商';
    const f = s.fetch;
    let fetch = null;
    if (!isObj(f)) errors.push(`${at}.fetch：缺少取得方式`);
    else if (f.type === 'ssh') fetch = validateSsh(f, `${at}.fetch`, errors);
    else if (f.type === 'file') {
      if (typeof f.path !== 'string' || !f.path.trim()) errors.push(`${at}.fetch.path：要填檔案路徑`);
      for (const k of Object.keys(f)) if (!['type', 'path'].includes(k)) errors.push(`${at}.fetch.${k}：不認得這個欄位（file 只能用 type、path）`);
      fetch = { type: 'file', path: expandHome(String(f.path ?? '').trim()) };
    } else errors.push(`${at}.fetch.type：只支援 "ssh" 和 "file"（刻意不支援執行指令和抓網址）`);
    let trigger = null;
    if (s.trigger !== undefined && s.trigger !== null) {
      const t = s.trigger;
      if (!isObj(t) || t.type !== 'ssh') errors.push(`${at}.trigger.type：只支援 "ssh"`);
      else if (f?.type !== 'ssh') errors.push(`${at}.trigger：只有 fetch.type 是 "ssh" 的來源才能設定（會連到同一組 hosts）`);
      else trigger = { ...validateSsh(t, `${at}.trigger`, errors, { trigger: true }), cooldownSec: intIn(t.cooldownSec, 30, 3600, 120), waitSec: intIn(t.waitSec, 10, 600, 90) };
    }
    const stale = isObj(s.staleAfterMin) ? s.staleAfterMin : {};
    if (errors.length > before) return;
    sources.push({
      id: s.id,
      label,
      enabled: s.enabled !== false,
      fetch,
      trigger,
      minIntervalSec: intIn(s.minIntervalSec, 10, 86400, 60),
      staleAfterMin: { market: intIn(stale.market, 1, 10080, 30), offHours: intIn(stale.offHours, 1, 43200, 1440) },
    });
  });
  return { sources, errors };
}

// 回傳 null：沒有設定檔（等於沒有任何來源，行為和以前一樣）
export async function loadSourcesConfig(file = sourcesConfigPath()) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    return { sources: [], errors: [`讀不到 broker-sources.json：${e.message}`] };
  }
  try {
    return validateSourcesConfig(JSON.parse(text.replace(/^﻿/, '')));
  } catch (e) {
    return { sources: [], errors: [`broker-sources.json 不是正確的 JSON：${e.message}`] };
  }
}

// ---------- 通用持股格式（schema 1） ----------

export class StateError extends Error {
  constructor(kind, message, details = []) {
    super(message);
    this.kind = kind; // 'schema' | 'source' | 'invalid'
    this.details = details;
  }
}

const validDate = (d) => typeof d === 'string' && DATE_RE.test(d) && new Date(d + 'T00:00:00Z').toISOString().slice(0, 10) === d;
const validIso = (t) => typeof t === 'string' && ISO_RE.test(t) && !Number.isNaN(Date.parse(t));
const num = (v) => typeof v === 'number' && Number.isFinite(v);

// 驗證並「重建」一份只含認得欄位的 state；不認得的欄位直接丟掉
export function validateState(data, expectedId) {
  if (!isObj(data)) throw new StateError('invalid', '內容不是 JSON 物件');
  if (data.schema !== SCHEMA) throw new StateError('schema', `格式版本不支援（schema ${JSON.stringify(data.schema ?? null)}，儀表板只認得 ${SCHEMA}）`);
  if (data.source !== expectedId) throw new StateError('source', `來源代號不一致：檔案裡是 ${JSON.stringify(data.source ?? null)}，設定檔是 "${expectedId}"`);
  const errors = [];
  if (!STATUSES.has(data.status)) errors.push(`status 只能是 ok、error、disabled、blocked`);
  if (!validIso(data.attemptAt)) errors.push('attemptAt 要是含時區的 ISO 8601 時間');
  if (data.lastSuccessAt !== null && !validIso(data.lastSuccessAt)) errors.push('lastSuccessAt 要是含時區的 ISO 8601 時間或 null');

  const positions = new Map();
  if (!Array.isArray(data.positions)) errors.push('positions 要是陣列');
  else data.positions.forEach((p, i) => {
    const at = `positions[${i}]`;
    if (!isObj(p)) return errors.push(`${at} 要是物件`);
    const id = typeof p.id === 'string' ? p.id.trim().toUpperCase() : null;
    if (!id || !STOCK_ID_RE.test(id)) return errors.push(`${at}.id 不是有效的股票代號`);
    if (!Number.isInteger(p.shares) || p.shares <= 0) return errors.push(`${at}.shares 要是正整數（單位：股）`);
    const prev = positions.get(id);
    const row = prev ?? { id, shares: 0 };
    row.shares += p.shares;
    const name = str(p.name, 40);
    if (name && !row.name) row.name = name;
    if (Number.isInteger(p.sharesYesterday) && p.sharesYesterday >= 0) row.sharesYesterday = (row.sharesYesterday ?? 0) + p.sharesYesterday;
    if (num(p.refPrice) && p.refPrice > 0) row.refPrice = p.refPrice;
    positions.set(id, row);
  });

  let fills = {};
  if (data.fills !== undefined && data.fills !== null) {
    if (!isObj(data.fills)) errors.push('fills 要是 { "YYYY-MM-DD": [ ... ] }');
    else for (const [date, list] of Object.entries(data.fills)) {
      if (!validDate(date)) { errors.push(`fills 的日期「${date}」要寫成 YYYY-MM-DD`); continue; }
      if (!Array.isArray(list)) { errors.push(`fills["${date}"] 要是陣列`); continue; }
      fills[date] = [];
      list.forEach((f, i) => {
        const at = `fills["${date}"][${i}]`;
        if (!isObj(f)) return errors.push(`${at} 要是物件`);
        const id = typeof f.id === 'string' ? f.id.trim().toUpperCase() : null;
        if (!id || !STOCK_ID_RE.test(id)) return errors.push(`${at}.id 不是有效的股票代號`);
        if (f.side !== 'buy' && f.side !== 'sell') return errors.push(`${at}.side 只能是 buy 或 sell`);
        if (!Number.isInteger(f.qty) || f.qty <= 0) return errors.push(`${at}.qty 要是正整數（單位：股）`);
        if (!num(f.price) || f.price <= 0) return errors.push(`${at}.price 要是大於 0 的數字`);
        for (const k of ['amount', 'fee', 'tax']) if (f[k] !== undefined && (!num(f[k]) || f[k] < 0)) return errors.push(`${at}.${k} 要是不小於 0 的數字`);
        fills[date].push({
          id, side: f.side, qty: f.qty, price: f.price,
          amount: num(f.amount) ? f.amount : Math.round(f.qty * f.price),
          fee: num(f.fee) ? f.fee : null,
          tax: num(f.tax) ? f.tax : null,
          time: typeof f.time === 'string' && /^\d{2}:\d{2}(:\d{2})?$/.test(f.time) ? f.time : null,
          session: typeof f.session === 'string' && /^[a-zA-Z]{1,20}$/.test(f.session) ? f.session : null,
        });
      });
    }
  }

  let error = null;
  if (isObj(data.error)) {
    error = {
      code: ['string', 'number'].includes(typeof data.error.code) ? String(data.error.code).slice(0, 16) : null,
      kind: ERROR_KINDS.has(data.error.kind) ? data.error.kind : 'internal',
      message: str(data.error.message, 200) ?? '',
    };
  }
  const warnings = (Array.isArray(data.warnings) ? data.warnings : []).filter(isObj).slice(0, 20).map((w) => ({
    id: typeof w.id === 'string' && STOCK_ID_RE.test(w.id.trim().toUpperCase()) ? w.id.trim().toUpperCase() : null,
    kind: typeof w.kind === 'string' && /^[a-z][a-z-]{0,19}$/.test(w.kind) ? w.kind : 'other',
    message: str(w.message, 200) ?? '',
  }));

  if (errors.length) throw new StateError('invalid', `格式有 ${errors.length} 個地方不對`, errors.slice(0, 20));
  const out = {
    schema: SCHEMA,
    source: expectedId,
    status: data.status,
    attemptAt: data.attemptAt,
    lastSuccessAt: data.lastSuccessAt,
    positions: [...positions.values()],
    fills,
    error,
    warnings,
  };
  if (validDate(data.tradeDate)) out.tradeDate = data.tradeDate;
  if (isObj(data.program)) out.program = { version: str(data.program.version, 32) ?? null, hash: str(data.program.hash, 80) ?? null };
  return out;
}

export function parseState(text, expectedId) {
  let data;
  try {
    data = JSON.parse(String(text).replace(/^﻿/, ''));
  } catch (e) {
    throw new StateError('invalid', `不是正確的 JSON：${e.message}`);
  }
  return validateState(data, expectedId);
}

// ---------- 取得 ----------

export class FetchError extends Error {
  constructor(message) {
    super(message);
    this.kind = 'unreachable';
  }
}

// 實際執行 ssh 的函式；測試時可以換成替身
export function runSsh(args, { timeoutMs }) {
  return new Promise((resolve) => {
    execFile('ssh', args, { timeout: timeoutMs, maxBuffer: MAX_BYTES, encoding: 'utf8', windowsHide: true }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout: stdout ?? '', stderr: stderr ?? '', timedOut: Boolean(err?.killed) });
    });
  });
}

// 組 ssh 參數：不讀使用者的 ssh 設定檔、只用指定的金鑰、不轉送任何東西，最後一個參數是主機名稱，
// 不帶任何遠端指令（遠端 authorized_keys 的 command= 決定要做什麼）。
export function sshArgs(host, { user, port, identityFile, connectTimeoutSec = 5 }) {
  return [
    '-F', '/dev/null',
    '-n', // stdin 接 /dev/null：就算遠端沒有設定 command=，也不會卡在互動 shell
    '-T',
    '-o', 'BatchMode=yes',
    '-o', `ConnectTimeout=${connectTimeoutSec}`,
    '-o', 'IdentitiesOnly=yes',
    '-o', `IdentityFile=${identityFile}`,
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'PermitLocalCommand=no',
    '-o', 'RequestTTY=no',
    ...(port ? ['-p', String(port)] : []),
    ...(user ? ['-l', user] : []),
    '--',
    host,
  ];
}

async function sshAcross(fetchCfg, identityFile, { runner = runSsh, deadlineMs }) {
  const start = Date.now();
  const errors = [];
  for (const [i, host] of fetchCfg.hosts.entries()) {
    const left = deadlineMs - (Date.now() - start);
    if (left < 500) { errors.push(`${host}：超過整體逾時`); break; }
    const connectTimeoutSec = Math.max(1, Math.min(5, Math.floor(left / 1000)));
    const r = await runner(sshArgs(host, { ...fetchCfg, identityFile, connectTimeoutSec }), { timeoutMs: left });
    if (r.code === 0) return { stdout: r.stdout, reach: i === 0 ? 'primary' : 'fallback', host };
    const why = r.timedOut ? '逾時' : (r.stderr.trim().split('\n').pop() || `結束代碼 ${r.code}`).slice(0, 160);
    errors.push(`${host}：${why}`);
  }
  throw new FetchError(`連不到來源（${errors.join('；')}）`);
}

export async function fetchSourceText(src, { runner = runSsh } = {}) {
  const f = src.fetch;
  if (f.type === 'file') {
    try {
      const st = await stat(f.path);
      if (st.size > MAX_BYTES) throw new FetchError(`檔案太大（${st.size} bytes）`);
      return { text: await readFile(f.path, 'utf8'), reach: 'file' };
    } catch (e) {
      if (e instanceof FetchError) throw e;
      throw new FetchError(e.code === 'ENOENT' ? '找不到來源檔案' : `讀不到來源檔案：${e.code ?? e.message}`);
    }
  }
  if (f.type === 'ssh') {
    const r = await sshAcross(f, f.identityFile, { runner, deadlineMs: f.timeoutSec * 1000 });
    return { text: r.stdout, reach: r.reach };
  }
  throw new FetchError(`不支援的取得方式 ${f.type}`);
}

// ---------- 快取 ----------

async function readJson(file) {
  try {
    return JSON.parse((await readFile(file, 'utf8')).replace(/^﻿/, ''));
  } catch {
    return null;
  }
}
export async function writeJsonAtomic(file, data) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, file);
}

// 快取格式：{ state（最後一份格式正確的資料）, pulledAt, reach, lastPull: { at, ok, kind, message, details } }
export async function readCache(id, dir = dataDir()) {
  const c = await readJson(cacheFile(id, dir));
  if (!isObj(c)) return null;
  let state = null;
  try { state = c.state ? validateState(c.state, id) : null; } catch { state = null; }
  return { state, pulledAt: typeof c.pulledAt === 'string' ? c.pulledAt : null, reach: c.reach ?? null, lastPull: isObj(c.lastPull) ? c.lastPull : null };
}

// 新資料失敗但沒帶持股時，沿用上一次成功的持股（來源程式應該自己保留，這裡多一層保護）
function keepLastGood(next, prev) {
  if (!prev || next.status === 'ok') return next;
  if (next.positions.length || !prev.positions.length) return next;
  if (next.lastSuccessAt && prev.lastSuccessAt && Date.parse(next.lastSuccessAt) > Date.parse(prev.lastSuccessAt)) return next;
  return { ...next, positions: prev.positions, fills: Object.keys(next.fills).length ? next.fills : prev.fills, lastSuccessAt: next.lastSuccessAt ?? prev.lastSuccessAt };
}

// 把 fills 併入本機成交帳本：同一天以最新拿到的那份為準，其他日期保留
export async function mergeLedger(id, fills, dir = dataDir()) {
  if (!fills || !Object.keys(fills).length) return false;
  const file = ledgerFile(id, dir);
  const cur = await readJson(file);
  const ledger = isObj(cur) && isObj(cur.fills) ? cur : { fills: {} };
  let changed = false;
  for (const [date, list] of Object.entries(fills)) {
    if (JSON.stringify(ledger.fills[date]) !== JSON.stringify(list)) { ledger.fills[date] = list; changed = true; }
  }
  if (changed) {
    ledger.fills = Object.fromEntries(Object.entries(ledger.fills).sort(([a], [b]) => a.localeCompare(b)));
    await writeJsonAtomic(file, ledger);
  }
  return changed;
}

const inflight = new Map();

// 拉一次並更新快取；永遠不丟例外，回傳最新的快取內容
export async function pullSource(src, { runner, dir = dataDir(), now = () => new Date() } = {}) {
  if (inflight.has(src.id)) return inflight.get(src.id);
  const p = (async () => {
    const prev = await readCache(src.id, dir);
    const at = now().toISOString();
    let next;
    try {
      const { text, reach } = await fetchSourceText(src, { runner });
      const state = keepLastGood(parseState(text, src.id), prev?.state);
      await mergeLedger(src.id, state.fills, dir);
      next = { state, pulledAt: at, reach, lastPull: { at, ok: true } };
    } catch (e) {
      const kind = e instanceof FetchError ? 'unreachable' : e instanceof StateError ? e.kind : 'invalid';
      next = { state: prev?.state ?? null, pulledAt: prev?.pulledAt ?? null, reach: prev?.reach ?? null, lastPull: { at, ok: false, kind, message: e.message, details: e.details ?? [] } };
    }
    await writeJsonAtomic(cacheFile(src.id, dir), next);
    return next;
  })().finally(() => inflight.delete(src.id));
  inflight.set(src.id, p);
  return p;
}

// ---------- 立即同步（觸發） ----------

const triggerState = new Map(); // id → { lastAt, syncing, result }

export function triggerInfo(src, now = Date.now()) {
  if (!src.trigger) return null;
  const t = triggerState.get(src.id);
  const until = t?.lastAt ? t.lastAt + src.trigger.cooldownSec * 1000 : 0;
  return {
    available: true,
    syncing: Boolean(t?.syncing),
    cooldownLeftSec: Math.max(0, Math.ceil((until - now) / 1000)),
    result: t?.result ?? null,
  };
}

export class TriggerError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 用觸發金鑰連一次（不帶任何指令內容），接著定時重新拉取，直到 attemptAt 比按下的時間新或超過 waitSec。
// 回傳背景工作的 promise（API 不等它）。
export function triggerSync(src, { runner, dir = dataDir(), pollMs = 10_000, now = () => Date.now() } = {}) {
  if (!src.trigger) throw new TriggerError(404, '這個來源沒有設定「立即同步」');
  const info = triggerInfo(src, now());
  if (info.syncing) throw new TriggerError(409, '同步中，請稍候');
  if (info.cooldownLeftSec > 0) throw new TriggerError(429, `剛同步過，${info.cooldownLeftSec} 秒後才能再按`, { retryAfter: info.cooldownLeftSec });
  const pressedAt = now();
  const t = { lastAt: pressedAt, syncing: true, result: null };
  triggerState.set(src.id, t);
  const job = (async () => {
    try {
      await sshAcross(src.fetch, src.trigger.identityFile, { runner, deadlineMs: src.fetch.timeoutSec * 1000 });
    } catch (e) {
      t.result = { ok: false, kind: 'unreachable', message: `觸發失敗：${e.message}`, at: new Date(now()).toISOString() };
      return t.result;
    }
    const deadline = pressedAt + src.trigger.waitSec * 1000;
    while (now() < deadline) {
      await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
      const c = await pullSource(src, { runner, dir });
      const a = c.state?.attemptAt ? Date.parse(c.state.attemptAt) : 0;
      if (c.lastPull?.ok && a > pressedAt) {
        t.result = { ok: true, status: c.state.status, at: new Date(now()).toISOString() };
        return t.result;
      }
    }
    t.result = { ok: false, kind: 'timeout', message: `來源程式在 ${src.trigger.waitSec} 秒內沒有更新，可能因為距離上次同步太近或超過每日上限而跳過`, at: new Date(now()).toISOString() };
    return t.result;
  })().finally(() => { t.syncing = false; });
  return job;
}

// ---------- 畫面狀態 ----------

const TZ_OFFSET_MIN = 8 * 60; // 台灣時間
const taipei = (ms) => new Date(ms + TZ_OFFSET_MIN * 60_000); // 用 getUTC* 讀台灣時間
export function isMarketHours(ms) {
  const d = taipei(ms);
  const wd = d.getUTCDay();
  const m = d.getUTCHours() * 60 + d.getUTCMinutes();
  return wd >= 1 && wd <= 5 && m >= 9 * 60 && m <= 13 * 60 + 35;
}
// 兩個時間之間有幾分鐘落在週一到週五（台灣時間）；週末不算，避免週一早上被判定成偏舊
export function weekdayMinutesBetween(fromMs, toMs) {
  if (toMs <= fromMs) return 0;
  let total = 0;
  let t = fromMs;
  while (t < toMs) {
    const d = taipei(t);
    const nextMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - TZ_OFFSET_MIN * 60_000;
    const end = Math.min(toMs, nextMidnight);
    const wd = d.getUTCDay();
    if (wd >= 1 && wd <= 5) total += (end - t) / 60_000;
    t = end;
  }
  return total;
}

// health：ok｜stale｜retrying｜disabled｜blocked｜unreachable｜invalid｜never
export function sourceHealth(src, cache, nowMs = Date.now()) {
  const state = cache?.state ?? null;
  const lp = cache?.lastPull ?? null;
  const hasData = Boolean(state?.lastSuccessAt) || Boolean(state?.positions?.length);
  const base = {
    label: src.label,
    hasData,
    status: state?.status ?? null,
    lastSuccessAt: state?.lastSuccessAt ?? null,
    attemptAt: state?.attemptAt ?? null,
    pulledAt: cache?.pulledAt ?? null,
    reach: cache?.reach ?? null,
    error: state?.error ?? null,
    warnings: state?.warnings ?? [],
    pullError: lp && !lp.ok ? { kind: lp.kind, message: lp.message, details: lp.details ?? [], at: lp.at } : null,
    trigger: triggerInfo(src, nowMs),
  };
  let health;
  if (lp && !lp.ok && (lp.kind === 'schema' || lp.kind === 'source' || lp.kind === 'invalid')) health = 'invalid';
  else if (lp && !lp.ok) health = 'unreachable';
  else if (!state) health = 'never';
  else if (state.status === 'disabled') health = 'disabled';
  else if (state.status === 'blocked') health = 'blocked';
  else if (!hasData) health = 'never'; // 從沒成功過：來源程式可能還在重試（error），畫面提示「尚未取得」
  else if (state.status === 'error') health = 'retrying';
  else if (!state.lastSuccessAt) health = 'never';
  else {
    const last = Date.parse(state.lastSuccessAt);
    const market = isMarketHours(nowMs);
    const age = market ? (nowMs - last) / 60_000 : weekdayMinutesBetween(last, nowMs);
    health = age > (market ? src.staleAfterMin.market : src.staleAfterMin.offHours) ? 'stale' : 'ok';
  }
  return { ...base, health };
}

// 測試用：清掉記憶體裡的觸發狀態
export function _resetTriggers() { triggerState.clear(); inflight.clear(); }
