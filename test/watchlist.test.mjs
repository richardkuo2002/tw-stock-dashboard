// 自選股：本機清單的讀寫與驗證、前後端共用的訊號計算、靜態版防護
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadWatchlist, saveWatchlist, normalizeWatchlist, watchlistFile, WatchlistError, WATCHLIST_MAX } from '../lib/watchlist.mjs';
import { signalsFor as serverSignals } from '../lib/snapshot.mjs';
import { signalsFor as browserSignals, sortSignals } from '../public/signals.js';

const ROOT = new URL('../', import.meta.url).pathname;

test('normalizeWatchlist：去重複、轉大寫、擋掉不合法的代號與超過上限', () => {
  assert.deepEqual(normalizeWatchlist(['2330', ' 0050 ', '2330', '2881a']), ['2330', '0050', '2881A']);
  assert.deepEqual(normalizeWatchlist([]), []);
  for (const bad of [['23'], ['2330; rm'], ['../x'], [2330], [null], 'abc', { ids: [] }]) {
    assert.throws(() => normalizeWatchlist(bad), WatchlistError, JSON.stringify(bad));
  }
  const many = Array.from({ length: WATCHLIST_MAX + 1 }, (_, i) => String(1000 + i));
  assert.throws(() => normalizeWatchlist(many), /最多/);
  assert.equal(normalizeWatchlist(many.slice(0, WATCHLIST_MAX)).length, WATCHLIST_MAX);
});

test('沒有檔案時是空的；存檔後讀得回來，而且不會留下暫存檔', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'watch-'));
  try {
    const file = join(dir, 'watchlist.local.json');
    assert.deepEqual(await loadWatchlist(file), []);
    assert.deepEqual(await saveWatchlist(['2330', '0050', '2330'], file), ['2330', '0050']);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), ['2330', '0050']);
    assert.deepEqual(await loadWatchlist(file), ['2330', '0050']);
    await assert.rejects(saveWatchlist(['bad'], file), WatchlistError);
    assert.deepEqual(await loadWatchlist(file), ['2330', '0050'], '存檔失敗時原本的檔案不變');
    assert.deepEqual(await readdir(dir), ['watchlist.local.json']);
    await writeFile(file, '{壞掉');
    assert.deepEqual(await loadWatchlist(file), [], '壞掉的檔案當作空的');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('WATCHLIST_FILE 可以指定檔案位置，預設是 repo 根目錄的 watchlist.local.json', () => {
  const old = process.env.WATCHLIST_FILE;
  try {
    delete process.env.WATCHLIST_FILE;
    assert.equal(watchlistFile(), resolve(ROOT, 'watchlist.local.json'));
    process.env.WATCHLIST_FILE = '/tmp/x.json';
    assert.equal(watchlistFile(), '/tmp/x.json');
  } finally {
    if (old === undefined) delete process.env.WATCHLIST_FILE; else process.env.WATCHLIST_FILE = old;
  }
});

// 假資料：60 天緩漲，最後一天爆量突破，外資連買 4 天
function fakeHist(id, drift) {
  const candles = Array.from({ length: 70 }, (_, i) => ({
    date: `2026-09-${String(i + 1).padStart(2, '0')}`, close: 100 + i * drift + (i === 69 ? 5 : 0), volume: i === 69 ? 9000 : 3000,
  }));
  const inst = Array.from({ length: 10 }, (_, i) => ({ date: `d${i}`, foreign: i >= 6 ? 100 : -50, trust: -1 }));
  return { id, candles, inst };
}

test('本機和公開版用同一份訊號計算，結果一致', () => {
  assert.equal(serverSignals, browserSignals, 'lib/snapshot.mjs 要直接用 public/signals.js');
  const s = browserSignals(fakeHist('2330', 0.5), '假股');
  assert.equal(s.id, '2330');
  assert.deepEqual(s.checks, { aboveMa20: true, maBull: true, volSurge: true, breakout20: true, foreignBuy3: true, trustBuy3: false });
  assert.equal(s.score, 5);
  assert.equal(s.foreignStreak, 4);
  assert.equal(browserSignals({ id: 'x', candles: [], inst: [] }, 'x'), null, '資料太短時回傳 null');
  const sorted = sortSignals([browserSignals(fakeHist('A', -0.5), 'a'), s]);
  assert.equal(sorted[0].id, '2330');
});

test('public/signals.js 可以直接給瀏覽器載入（沒有 import Node 模組）', () => {
  const src = readFileSync(resolve(ROOT, 'public/signals.js'), 'utf8');
  assert.doesNotMatch(src, /^\s*import\b|\bimport\(|\brequire\(/m);
});

test('watchlist.local.json 被 .gitignore 忽略，靜態版建置會擋下它', () => {
  for (const f of ['watchlist.local.json', 'watchlist.local.json.123.456.tmp']) {
    assert.doesNotThrow(() => execFileSync('git', ['check-ignore', '-q', '--no-index', f], { cwd: ROOT }), `${f} 應該被忽略`);
  }
  const build = readFileSync(resolve(ROOT, 'scripts/build-static.mjs'), 'utf8');
  assert.match(build, /watchlist\\\.local/, 'build-static 的檔名掃描要擋 watchlist.local*.json');
  assert.doesNotMatch(build, /config\.watchlist/, '公開版不再有預設自選股');
  const cfg = JSON.parse(readFileSync(resolve(ROOT, 'config.json'), 'utf8'));
  assert.ok(!cfg.watchlist?.length, 'config.json 不能再寫死自選股');
});
