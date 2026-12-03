// 從面板寫入成本基準、處理重複：全部用暫存資料夾與假資料（虛構來源 mybroker），不會讀到真實持股。
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pullSource, validateSourcesConfig, costFile } from '../lib/broker-sources.mjs';
import { handleEditApi, mergeLots, validateCostInput, EditError } from '../lib/portfolio-edit.mjs';
import { loadAllHoldings } from '../lib/portfolio.mjs';

const FIXTURE = new URL('./fixtures/state.ok.json', import.meta.url);
let dir, server, port, opts;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pf-edit-test-'));
  const statePath = join(dir, 'state.json');
  await writeFile(statePath, await readFile(FIXTURE, 'utf8')); // 0050 1500 股、2330 2000 股
  const cfg = { sources: [
    { id: 'mybroker', label: '主要券商', fetch: { type: 'file', path: statePath } },
    { id: 'offbroker', label: '停用', enabled: false, fetch: { type: 'file', path: statePath } },
  ] };
  await writeFile(join(dir, 'broker-sources.json'), JSON.stringify(cfg));
  await pullSource(validateSourcesConfig(cfg).sources[0], { dir });
  opts = { dir, configFile: join(dir, 'broker-sources.json'), manualFile: join(dir, 'portfolio.json'), today: '2026-12-03' };
  server = createServer(async (req, res) => {
    if (!(await handleEditApi(req, res, new URL(req.url, 'http://x').pathname, opts))) { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});
afterEach(async () => {
  await new Promise((r) => server.close(r));
  await rm(dir, { recursive: true, force: true });
});

// 用 http.request 才能自己指定 Host 標頭
function call(path, { method = 'POST', body, headers = {} } = {}) {
  const data = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const h = { Host: `localhost:${port}`, 'X-TW-Deck': '1', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers };
  for (const k of Object.keys(h)) if (h[k] === null) delete h[k];
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: h }, (res) => {
      let t = '';
      res.on('data', (c) => (t += c));
      res.on('end', () => resolve({ status: res.statusCode, body: t ? JSON.parse(t) : null }));
    });
    req.on('error', reject);
    req.end(data);
  });
}
const COST = '/api/broker-sources/mybroker/cost';
const ADOPT = '/api/broker-sources/mybroker/adopt';
const readJson = async (f) => JSON.parse(await readFile(f, 'utf8'));
const cf = () => costFile('mybroker', dir);

test('填寫成本基準：寫入成功，之後就能算出成本', async () => {
  const r = await call(COST, { body: { id: '2330', shares: 2000, cost: 612.5, date: '2026-12-01' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.backup, false, '原本沒有檔案就不用備份');
  const saved = await readJson(cf());
  assert.equal(saved.length, 1);
  assert.deepEqual({ ...saved[0], note: undefined }, { id: '2330', shares: 2000, cost: 612.5, date: '2026-12-01', note: undefined });

  const { lots } = await loadAllHoldings({ configFile: opts.configFile, dir, manualFile: opts.manualFile, now: () => Date.parse('2026-12-03T10:00:00+08:00') });
  const l2330 = lots.filter((l) => l.id === '2330');
  assert.equal(l2330.length, 1);
  assert.equal(l2330[0].cost, 612.5);
});

test('修改既有成本：同一檔的舊紀錄全換掉，其他檔保留，並備份成 .bak', async () => {
  const before = [
    { id: '2330', shares: 1000, cost: 500, date: '2026-01-01' },
    { id: '2330', shares: 1000, cost: 520, date: '2026-02-01', name: '範例股' },
    { id: '0050', shares: 1000, cost: 70, date: '2026-11-01' },
  ];
  await writeFile(cf(), JSON.stringify(before));
  const r = await call(COST, { body: { id: '2330', shares: 2000, cost: 600, date: '2026-12-02' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.replaced, 2);
  assert.equal(r.body.backup, true);
  assert.deepEqual(await readJson(cf() + '.bak'), before, '.bak 是寫入前的原檔');
  const after = await readJson(cf());
  assert.deepEqual(after.map((x) => [x.id, x.cost]), [['0050', 70], ['2330', 600]]);
  assert.equal(after[1].name, '範例股', '名稱保留');
  assert.ok(!(await readdir(dir)).some((f) => f.endsWith('.tmp')), '沒有留下暫存檔');
});

test('成本基準檔是 { holdings } 格式時保持原本的外形', async () => {
  await writeFile(cf(), JSON.stringify({ holdings: [{ id: '0050', shares: 1500, cost: 70 }] }));
  const r = await call(COST, { body: { id: '2330', shares: 2000, cost: 600, date: '2026-12-02' } });
  assert.equal(r.status, 200);
  const after = await readJson(cf());
  assert.ok(Array.isArray(after.holdings));
  assert.equal(after.holdings.length, 2);
});

test('非法輸入一律 400，不寫任何檔案', async () => {
  const ok = { id: '2330', shares: 2000, cost: 600, date: '2026-12-02' };
  const cases = [
    { ...ok, id: 2330 },
    { ...ok, id: '23' },
    { ...ok, id: '../x' },
    { ...ok, shares: 0 },
    { ...ok, shares: -5 },
    { ...ok, shares: 10.5 },
    { ...ok, shares: '2000' },
    { ...ok, cost: 0 },
    { ...ok, cost: -1 },
    { ...ok, cost: '600' },
    { ...ok, date: '2026/12/02' },
    { ...ok, date: '2026-02-30' },
    { ...ok, date: '2026-12-31' }, // 晚於今天（2026-12-03）
    { ...ok, date: undefined },
    { ...ok, extra: 1 },
    [ok],
  ];
  for (const body of cases) {
    const r = await call(COST, { body });
    assert.equal(r.status, 400, `應該擋下 ${JSON.stringify(body)}`);
    assert.match(r.body.error, /[一-鿿]/, '錯誤訊息是中文');
  }
  assert.equal((await call(COST, { body: '{not json' })).status, 400);
  assert.ok(!existsSync(cf()));
});

test('不在來源庫存裡的代號、未設定或停用的來源都擋下', async () => {
  assert.equal((await call(COST, { body: { id: '2317', shares: 1000, cost: 100, date: '2026-12-02' } })).status, 409);
  assert.equal((await call('/api/broker-sources/nobroker/cost', { body: { id: '2330', shares: 1, cost: 1, date: '2026-12-02' } })).status, 404);
  assert.equal((await call('/api/broker-sources/offbroker/cost', { body: { id: '2330', shares: 1, cost: 1, date: '2026-12-02' } })).status, 404);
  assert.ok(!existsSync(cf()));
});

test('成本基準檔原本格式有錯時不覆蓋', async () => {
  await writeFile(cf(), '[{ "id": "2330", "shares": 1000, }]');
  const r = await call(COST, { body: { id: '2330', shares: 2000, cost: 600, date: '2026-12-02' } });
  assert.equal(r.status, 409);
  assert.equal(await readFile(cf(), 'utf8'), '[{ "id": "2330", "shares": 1000, }]');
});

test('防護：缺標頭、Host 不對、Origin 不是本機、不是 POST、Content-Type 不對、內容太大都擋下', async () => {
  const body = { id: '2330', shares: 2000, cost: 600, date: '2026-12-02' };
  const cases = [
    [{ headers: { 'X-TW-Deck': null } }, 403],
    [{ headers: { 'X-TW-Deck': '0' } }, 403],
    [{ headers: { Host: 'evil.example' } }, 403],
    [{ headers: { Host: 'localhost.evil.example:5173' } }, 403],
    [{ headers: { Origin: 'https://evil.example' } }, 403],
    [{ headers: { Origin: 'http://localhost.evil.example' } }, 403],
    [{ headers: { 'Content-Type': 'text/plain' } }, 415],
    [{ headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }, 415],
    [{ method: 'GET', body: undefined, headers: { 'Content-Length': null, 'Content-Type': null } }, 405],
    [{ method: 'PUT' }, 405],
    [{ body: { ...body, pad: 'x'.repeat(5000) } }, 413],
  ];
  for (const [o, status] of cases) {
    const r = await call(COST, { body, ...o });
    assert.equal(r.status, status, JSON.stringify(o).slice(0, 120));
    assert.ok(r.body?.error, '有錯誤訊息');
  }
  assert.ok(!existsSync(cf()));
  // 本機 Origin、[::1]、127.0.0.1 都可以
  assert.equal((await call(COST, { body, headers: { Origin: `http://localhost:${port}` } })).status, 200);
  assert.equal((await call(COST, { body, headers: { Host: `127.0.0.1:${port}` } })).status, 200);
});

test('股數加權平均成本，日期取最晚的 date，都沒有就用今天', () => {
  assert.deepEqual(
    mergeLots([{ shares: 1000, cost: 500, date: '2026-01-02' }, { shares: 3000, cost: 600, date: '2026-05-12' }], '2026-12-03'),
    { shares: 4000, cost: 575, date: '2026-05-12' },
  );
  assert.deepEqual(mergeLots([{ shares: 300, cost: 10.1, date: null }, { shares: 700, cost: 10.2, date: null }], '2026-12-03'),
    { shares: 1000, cost: 10.17, date: '2026-12-03' });
});

test('改用券商資料：從 portfolio.json 移除、成本搬進成本基準檔，兩個檔都備份', async () => {
  const manual = [
    { id: '2330', shares: 500, cost: 500, date: '2026-01-02' },
    { id: '2603', shares: 1000, cost: 150, note: '其他券商' },
    { id: '2330', shares: 1500, cost: 620, date: '2026-05-12' },
  ];
  await writeFile(opts.manualFile, JSON.stringify(manual));
  await writeFile(cf(), JSON.stringify([{ id: '0050', shares: 1000, cost: 70, date: '2026-11-01' }]));
  const r = await call(ADOPT, { body: { id: '2330' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.cost, 590); // (500×500 + 1500×620) / 2000
  assert.equal(r.body.shares, 2000);
  assert.equal(r.body.date, '2026-05-12');
  assert.deepEqual(r.body.files, ['portfolio.json', 'portfolio.mybroker-cost.json']);

  assert.deepEqual(await readJson(opts.manualFile), [manual[1]]);
  assert.deepEqual(await readJson(opts.manualFile + '.bak'), manual);
  const cost = await readJson(cf());
  assert.deepEqual(cost.map((x) => [x.id, x.shares, x.cost, x.date]), [['0050', 1000, 70, '2026-11-01'], ['2330', 2000, 590, '2026-05-12']]);
  assert.ok(existsSync(cf() + '.bak'));

  // 之後不再提示重複，而且 2330 的成本算得出來
  const { lots, notices } = await loadAllHoldings({ configFile: opts.configFile, dir, manualFile: opts.manualFile, now: () => Date.parse('2026-12-03T10:00:00+08:00') });
  assert.deepEqual(notices.duplicates, []);
  assert.equal(lots.find((l) => l.id === '2330' && l.source === 'mybroker').cost, 590);
});

test('改用券商資料：沒有日期時用今天；手動檔沒有這檔或輸入不對時擋下', async () => {
  await writeFile(opts.manualFile, JSON.stringify([{ id: '2330', shares: 2000, cost: 600 }]));
  const r = await call(ADOPT, { body: { id: '2330' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.date, '2026-12-03');
  assert.equal((await call(ADOPT, { body: { id: '2330' } })).status, 409, '已經搬過了');
  assert.equal((await call(ADOPT, { body: { id: '2330', cost: 1 } })).status, 400);
  assert.equal((await call(ADOPT, { body: { id: 'abc' } })).status, 400);
  assert.equal((await call(ADOPT, { body: { id: '0050' }, headers: { 'X-TW-Deck': null } })).status, 403);
});

test('validateCostInput 會統一代號大小寫、把成本四捨五入到小數 4 位', () => {
  assert.deepEqual(validateCostInput({ id: '00632r', shares: 1, cost: 1.234567, date: '2026-12-01' }, { today: '2026-12-03' }),
    { id: '00632R', shares: 1, cost: 1.2346, date: '2026-12-01' });
  assert.throws(() => validateCostInput(null), EditError);
});
