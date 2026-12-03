// 券商同步接口：設定驗證、格式驗證、ssh 參數、取得與快取、狀態判斷、立即同步
// 全部用假資料與虛構來源 mybroker；ssh 用替身，不會真的連線。
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  validateSourcesConfig, loadSourcesConfig, validateState, parseState, StateError, sshArgs, fetchSourceText,
  pullSource, readCache, cacheFile, ledgerFile, sourceHealth, isMarketHours, weekdayMinutesBetween,
  triggerSync, triggerInfo, TriggerError, _resetTriggers,
} from '../lib/broker-sources.mjs';

const FIXTURE = new URL('./fixtures/state.ok.json', import.meta.url);
const okText = () => readFile(FIXTURE, 'utf8');
const okState = async () => JSON.parse(await okText());
const tmp = () => mkdtemp(join(tmpdir(), 'broker-test-'));

const sshSource = (extra = {}) => validateSourcesConfig({
  sources: [{
    id: 'mybroker', label: '主要券商',
    fetch: { type: 'ssh', hosts: ['a.example', 'b.example'], user: 'syncuser', identityFile: '/keys/pull', timeoutSec: 10 },
    trigger: { type: 'ssh', identityFile: '/keys/trigger', cooldownSec: 120, waitSec: 30 },
    ...extra,
  }],
}).sources[0];

beforeEach(() => _resetTriggers());

// ---------- 設定檔 ----------

test('範例設定檔 broker-sources.example.json 驗證通過', async () => {
  const cfg = await loadSourcesConfig(new URL('../broker-sources.example.json', import.meta.url).pathname);
  assert.deepEqual(cfg.errors, []);
  assert.equal(cfg.sources.length, 2);
  assert.equal(cfg.sources[0].fetch.type, 'ssh');
  assert.equal(cfg.sources[0].trigger.cooldownSec, 120);
  assert.equal(cfg.sources[1].enabled, false);
  assert.ok(!cfg.sources[1].fetch.path.startsWith('~'), '路徑的 ~ 要展開');
});

test('沒有設定檔時回傳 null（等於沒有任何來源）', async () => {
  assert.equal(await loadSourcesConfig('/nonexistent/broker-sources.json'), null);
});

test('設定檔：不支援執行指令、抓網址；擋掉會被當成 ssh 參數的主機與使用者名稱', () => {
  const bad = (fetch) => validateSourcesConfig({ sources: [{ id: 'x', fetch }] });
  assert.match(bad({ type: 'exec', command: 'rm -rf /' }).errors[0], /只支援 "ssh" 和 "file"/);
  assert.match(bad({ type: 'http', url: 'https://example.com' }).errors[0], /只支援/);
  assert.ok(bad({ type: 'ssh', hosts: ['-oProxyCommand=evil'], identityFile: '/k' }).errors.length);
  assert.ok(bad({ type: 'ssh', hosts: ['ok.example'], user: '-oX', identityFile: '/k' }).errors.length);
  assert.ok(bad({ type: 'ssh', hosts: ['ok.example'], identityFile: '/k', command: 'cat /etc/passwd' }).errors.some((e) => /command/.test(e)));
  assert.ok(bad({ type: 'file', path: '/x', command: 'y' }).errors.length);
  const r = validateSourcesConfig({ sources: [{ id: 'Bad ID', fetch: { type: 'file', path: '/x' } }, { id: 'ok', fetch: { type: 'file', path: '/x' } }] });
  assert.equal(r.sources.length, 1, '有問題的來源略過，其他照常');
  assert.equal(r.errors.length, 1);
});

test('設定檔：trigger 只能搭配 ssh 來源', () => {
  const r = validateSourcesConfig({ sources: [{ id: 'x', fetch: { type: 'file', path: '/x' }, trigger: { type: 'ssh', identityFile: '/k' } }] });
  assert.match(r.errors[0], /trigger/);
});

// ---------- 通用格式 ----------

test('格式驗證：只留下認得的欄位（帳號之類的欄位直接丟掉）', async () => {
  const s = validateState(await okState(), 'mybroker');
  assert.equal(s.account, undefined);
  assert.equal(s.disclaimer, undefined, 'disclaimer 不保存（畫面用自己的固定文字）');
  assert.deepEqual(s.positions.map((p) => [p.id, p.shares]), [['0050', 1500], ['2330', 2000]]);
  assert.equal(s.fills['2026-12-02'][0].fee, 51);
  assert.equal(s.warnings[0].kind, 'margin');
});

test('格式驗證：schema 版本、source 不一致、股數不是正整數都拒絕', async () => {
  const base = await okState();
  assert.throws(() => validateState({ ...base, schema: 2 }, 'mybroker'), (e) => e instanceof StateError && e.kind === 'schema');
  assert.throws(() => validateState(base, 'other'), (e) => e.kind === 'source');
  assert.throws(() => validateState({ ...base, positions: [{ id: '2330', shares: 1.5 }] }, 'mybroker'), (e) => e.kind === 'invalid');
  assert.throws(() => validateState({ ...base, attemptAt: '2026-12-02 10:00' }, 'mybroker'), /格式有/);
  assert.throws(() => parseState('{oops', 'mybroker'), (e) => e.kind === 'invalid');
});

test('格式驗證：同一代號多筆（例如整股＋零股）合併', async () => {
  const s = validateState({ ...(await okState()), positions: [{ id: '2330', shares: 1000 }, { id: '2330', shares: 37 }] }, 'mybroker');
  assert.deepEqual(s.positions, [{ id: '2330', shares: 1037 }]);
});

// ---------- ssh ----------

test('ssh 參數：不讀使用者設定檔、不帶任何遠端指令（主機名稱是最後一個參數）', () => {
  const args = sshArgs('a.example', { user: 'syncuser', identityFile: '/keys/pull' });
  assert.equal(args.at(-1), 'a.example');
  assert.equal(args.at(-2), '--');
  for (const want of ['-F', '/dev/null', '-n', 'BatchMode=yes', 'IdentitiesOnly=yes', 'IdentityFile=/keys/pull', 'ClearAllForwardings=yes', 'StrictHostKeyChecking=yes']) {
    assert.ok(args.includes(want), `缺少 ${want}`);
  }
});

test('ssh 取得：第一台連不到時改連第二台，並記錄是哪一台', async () => {
  const calls = [];
  const runner = async (args) => {
    calls.push(args);
    return args.at(-1) === 'a.example' ? { code: 255, stdout: '', stderr: 'ssh: connect to host a.example port 22: Connection refused', timedOut: false } : { code: 0, stdout: await okText(), stderr: '' };
  };
  const r = await fetchSourceText(sshSource(), { runner });
  assert.equal(r.reach, 'fallback');
  assert.equal(calls.length, 2);
  assert.ok(calls.every((a) => a.at(-2) === '--'), '每次都不帶遠端指令');
});

test('ssh 取得：全部連不到時丟出 unreachable', async () => {
  const runner = async () => ({ code: 255, stdout: '', stderr: 'Host key verification failed.', timedOut: false });
  await assert.rejects(fetchSourceText(sshSource(), { runner }), (e) => e.kind === 'unreachable' && /Host key/.test(e.message));
});

// ---------- 取得與快取 ----------

test('file 來源：成功時寫快取與成交帳本；連不到或格式錯時保留上一次的資料', async () => {
  const dir = await tmp();
  try {
    const statePath = join(dir, 'state.json');
    const src = validateSourcesConfig({ sources: [{ id: 'mybroker', label: '主要券商', fetch: { type: 'file', path: statePath } }] }).sources[0];

    await writeFile(statePath, await okText());
    let c = await pullSource(src, { dir });
    assert.equal(c.lastPull.ok, true);
    assert.equal(c.reach, 'file');
    assert.equal(c.state.positions.length, 2);
    const ledger = JSON.parse(await readFile(ledgerFile('mybroker', dir), 'utf8'));
    assert.equal(ledger.fills['2026-12-02'].length, 1);
    const raw = await readFile(cacheFile('mybroker', dir), 'utf8');
    assert.ok(!raw.includes('account'), '快取不能存不認得的欄位');

    await rm(statePath);
    c = await pullSource(src, { dir });
    assert.equal(c.lastPull.ok, false);
    assert.equal(c.lastPull.kind, 'unreachable');
    assert.equal(c.state.positions.length, 2, '連不到時保留上一次的持股');

    await writeFile(statePath, JSON.stringify({ ...(await okState()), schema: 9 }));
    c = await pullSource(src, { dir });
    assert.equal(c.lastPull.kind, 'schema');
    assert.equal(c.state.positions.length, 2, '格式錯時保留上一次的持股');
    assert.equal((await readCache('mybroker', dir)).state.status, 'ok');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('來源回報失敗卻沒帶持股時，沿用上一次成功的持股（多一層保護）', async () => {
  const dir = await tmp();
  try {
    const statePath = join(dir, 'state.json');
    const src = validateSourcesConfig({ sources: [{ id: 'mybroker', fetch: { type: 'file', path: statePath } }] }).sources[0];
    await writeFile(statePath, await okText());
    await pullSource(src, { dir });
    const failed = { ...(await okState()), status: 'error', attemptAt: '2026-12-02T10:10:00+08:00', positions: [], fills: {}, error: { code: 'E1', kind: 'network', message: '網路錯誤' } };
    await writeFile(statePath, JSON.stringify(failed));
    const c = await pullSource(src, { dir });
    assert.equal(c.state.status, 'error');
    assert.equal(c.state.positions.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------- 狀態判斷 ----------

const T = (iso) => Date.parse(iso);
const MARKET_NOW = T('2026-12-02T10:00:00+08:00'); // 週三盤中
const OFF_NOW = T('2026-12-02T20:00:00+08:00'); // 週三晚上

test('盤中時間與週末不計時間', () => {
  assert.equal(isMarketHours(MARKET_NOW), true);
  assert.equal(isMarketHours(OFF_NOW), false);
  assert.equal(isMarketHours(T('2026-12-05T10:00:00+08:00')), false, '週六');
  // 週五 18:00 → 週一 08:00：只算週五 6 小時 + 週一 8 小時
  assert.equal(weekdayMinutesBetween(T('2026-12-04T18:00:00+08:00'), T('2026-12-07T08:00:00+08:00')), 14 * 60);
});

test('畫面狀態：每一種情況', async () => {
  const src = sshSource();
  const ok = validateState(await okState(), 'mybroker');
  const cache = (state, lastPull = { at: 'x', ok: true }) => ({ state, pulledAt: 'x', reach: 'primary', lastPull });
  const h = (c, now = MARKET_NOW) => sourceHealth(src, c, now).health;

  assert.equal(h(cache(ok), T('2026-12-02T10:20:00+08:00')), 'ok');
  assert.equal(h(cache(ok), T('2026-12-02T10:40:00+08:00')), 'stale', '盤中超過 30 分鐘');
  assert.equal(h(cache(ok), T('2026-12-02T20:00:00+08:00')), 'ok', '盤後 10 小時還不算偏舊');
  assert.equal(h(cache(ok), T('2026-12-03T20:00:00+08:00')), 'stale', '盤後超過 1 天');
  assert.equal(h({ ...cache({ ...ok, lastSuccessAt: '2026-12-04T18:00:00+08:00' }) }, T('2026-12-07T08:30:00+08:00')), 'ok', '週末不算');

  const err = (status, kind, code) => ({ ...ok, status, error: { code, kind, message: '測試訊息' } });
  assert.equal(h(cache(err('error', 'network', 'E100'))), 'retrying');
  assert.equal(h(cache(err('disabled', 'config', 'E901'))), 'disabled');
  assert.equal(h(cache(err('disabled', 'permission', 'E950'))), 'disabled');
  assert.equal(h(cache(err('disabled', 'auth', 'E1'))), 'disabled');
  assert.equal(h(cache(err('blocked', 'internal', 'E902'))), 'blocked');
  assert.equal(h(cache(ok, { at: 'x', ok: false, kind: 'unreachable', message: '連不到' })), 'unreachable');
  assert.equal(h(cache(ok, { at: 'x', ok: false, kind: 'schema', message: '格式版本不支援' })), 'invalid');
  assert.equal(h(cache({ ...ok, lastSuccessAt: null, positions: [] })), 'never');
  assert.equal(h(cache({ ...err('error', 'network', 'E100'), lastSuccessAt: null, positions: [] })), 'never', '從沒成功過、還在重試');
  assert.equal(h(null), 'never');
  assert.equal(h({ state: null, lastPull: { at: 'x', ok: false, kind: 'unreachable', message: '' } }), 'unreachable');

  const full = sourceHealth(src, cache(ok), MARKET_NOW);
  assert.equal(full.label, '主要券商');
  assert.equal(full.hasData, true);
  assert.equal(full.trigger.available, true);
});

// ---------- 立即同步 ----------

test('立即同步：用觸發金鑰連一次（不帶指令），之後重新拉取直到 attemptAt 變新；冷卻期間擋下', async () => {
  const dir = await tmp();
  try {
    let clock = T('2026-12-02T10:00:00+08:00');
    const now = () => clock;
    const calls = [];
    let triggered = false;
    const runner = async (args) => {
      calls.push(args);
      const key = args[args.indexOf('IdentitiesOnly=yes') + 2];
      if (key === 'IdentityFile=/keys/trigger') { triggered = true; return { code: 0, stdout: '', stderr: '' }; }
      const s = await okState();
      const at = triggered ? '2026-12-02T10:00:30+08:00' : '2026-12-02T09:50:00+08:00';
      return { code: 0, stdout: JSON.stringify({ ...s, attemptAt: at, lastSuccessAt: at }), stderr: '' };
    };
    const src = sshSource();
    const job = triggerSync(src, { runner, dir, pollMs: 1, now: () => { clock += 5000; return clock; } });
    assert.equal(triggerInfo(src, clock).syncing, true);
    assert.throws(() => triggerSync(src, { runner, dir, now }), (e) => e instanceof TriggerError && e.status === 409);
    const r = await job;
    assert.equal(r.ok, true);
    assert.ok(calls[0].includes('IdentityFile=/keys/trigger'));
    assert.equal(calls[0].at(-1), 'a.example', '觸發也不帶任何指令內容');
    assert.throws(() => triggerSync(src, { runner, dir, now }), (e) => e.status === 429 && e.retryAfter > 0);
    clock += 200_000;
    assert.equal(triggerInfo(src, clock).cooldownLeftSec, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('立即同步：來源程式沒有在 waitSec 內更新時，回報可能被跳過', async () => {
  const dir = await tmp();
  try {
    let clock = T('2026-12-02T10:00:00+08:00');
    const runner = async () => ({ code: 0, stdout: await okText(), stderr: '' }); // attemptAt 永遠是 10:00:00，不會比按下的時間新
    const r = await triggerSync(sshSource(), { runner, dir, pollMs: 1, now: () => (clock += 10_000) });
    assert.equal(r.ok, false);
    assert.equal(r.kind, 'timeout');
    assert.match(r.message, /跳過/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('立即同步：沒有設定 trigger 的來源回 404', () => {
  const src = sshSource({ trigger: undefined });
  assert.throws(() => triggerSync(src), (e) => e.status === 404);
});
