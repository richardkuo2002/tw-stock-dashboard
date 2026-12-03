// 從面板寫入成本基準、處理重複：全部用暫存資料夾與假資料（虛構來源 mybroker），不會讀到真實持股。
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pullSource, validateSourcesConfig, costFile } from '../lib/broker-sources.mjs';
import { handleEditApi, summarizeLots, validateCostInput, EditError } from '../lib/portfolio-edit.mjs';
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
const one = (id, shares, cost, date) => ({ id, lots: [{ date, shares, cost }] });
const holdings = () => loadAllHoldings({ configFile: opts.configFile, dir, manualFile: opts.manualFile, now: () => Date.parse('2026-12-03T10:00:00+08:00') });

test('填寫成本基準：寫入成功，之後就能算出成本', async () => {
  const r = await call(COST, { body: one('2330', 2000, 612.5, '2026-12-01') });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.backup, false, '原本沒有檔案就不用備份');
  assert.equal(r.body.diff, 0);
  assert.equal(r.body.avgCost, 612.5);
  const saved = await readJson(cf());
  assert.equal(saved.length, 1);
  assert.deepEqual({ ...saved[0], note: undefined }, { id: '2330', shares: 2000, cost: 612.5, date: '2026-12-01', note: undefined });

  const { lots } = await holdings();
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
  const r = await call(COST, { body: one('2330', 2000, 600, '2026-12-02') });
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
  const r = await call(COST, { body: one('2330', 2000, 600, '2026-12-02') });
  assert.equal(r.status, 200);
  const after = await readJson(cf());
  assert.ok(Array.isArray(after.holdings));
  assert.equal(after.holdings.length, 2);
});

test('非法輸入一律 400，不寫任何檔案', async () => {
  const lot = { date: '2026-12-02', shares: 2000, cost: 600 };
  const ok = { id: '2330', lots: [lot] };
  const bad = (l) => ({ id: '2330', lots: [lot, { ...lot, ...l }] }); // 第 2 批有問題
  const cases = [
    { ...ok, id: 2330 },
    { ...ok, id: '23' },
    { ...ok, id: '../x' },
    { id: '2330' },
    { id: '2330', lots: [] },
    { id: '2330', lots: lot },
    { id: '2330', lots: Array.from({ length: 51 }, () => lot) },
    bad({ shares: 0 }),
    bad({ shares: -5 }),
    bad({ shares: 10.5 }),
    bad({ shares: '2000' }),
    bad({ cost: 0 }),
    bad({ cost: -1 }),
    bad({ cost: '600' }),
    bad({ date: '2026/12/02' }),
    bad({ date: '2026-02-30' }),
    bad({ date: '2026-12-31' }), // 晚於今天（2026-12-03）
    bad({ date: undefined }), // 日期一定要填
    bad({ date: '' }),
    bad({ note: 'x' }),
    { ...ok, extra: 1 },
    { id: '2330', shares: 2000, cost: 600, date: '2026-12-02' }, // 舊格式
    [ok],
  ];
  for (const body of cases) {
    const r = await call(COST, { body });
    assert.equal(r.status, 400, `應該擋下 ${JSON.stringify(body)}`);
    assert.match(r.body.error, /[一-鿿]/, '錯誤訊息是中文');
    if (body.lots?.length === 2) assert.match(r.body.details.join(), /第 2 批/, '指出是第幾批');
  }
  assert.equal((await call(COST, { body: '{not json' })).status, 400);
  assert.ok(!existsSync(cf()));
});

test('不在來源庫存裡的代號、未設定或停用的來源都擋下', async () => {
  assert.equal((await call(COST, { body: one('2317', 1000, 100, '2026-12-02') })).status, 409);
  assert.equal((await call('/api/broker-sources/nobroker/cost', { body: one('2330', 1, 1, '2026-12-02') })).status, 404);
  assert.equal((await call('/api/broker-sources/offbroker/cost', { body: one('2330', 1, 1, '2026-12-02') })).status, 404);
  assert.ok(!existsSync(cf()));
});

test('成本基準檔原本格式有錯時不覆蓋', async () => {
  await writeFile(cf(), '[{ "id": "2330", "shares": 1000, }]');
  const r = await call(COST, { body: one('2330', 2000, 600, '2026-12-02') });
  assert.equal(r.status, 409);
  assert.equal(await readFile(cf(), 'utf8'), '[{ "id": "2330", "shares": 1000, }]');
});

test('防護：缺標頭、Host 不對、Origin 不是本機、不是 POST、Content-Type 不對、內容太大都擋下', async () => {
  const body = one('2330', 2000, 600, '2026-12-02');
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
    [{ body: { ...body, pad: 'x'.repeat(9000) } }, 413],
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

test('分批填寫：多批逐筆寫入，加總對得上就有平均成本，之後能算出成本', async () => {
  const lots = [
    { date: '2026-06-15', shares: 1500, cost: 620 },
    { date: '2026-01-02', shares: 500, cost: 500 },
  ];
  const r = await call(COST, { body: { id: '2330', lots } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.lots, r.body.shares, r.body.sourceShares, r.body.diff, r.body.avgCost], [2, 2000, 2000, 0, 590]);
  const saved = await readJson(cf());
  assert.deepEqual(saved.map((x) => [x.id, x.date, x.shares, x.cost]), [['2330', '2026-01-02', 500, 500], ['2330', '2026-06-15', 1500, 620]], '依日期排好，逐筆保留');
  const { lots: all, sync } = await holdings();
  const l = all.filter((x) => x.id === '2330');
  assert.equal(l.length, 1);
  assert.equal(l[0].cost, 590, 'brokerLots 會把各批加總');
  assert.deepEqual(sync.mybroker.costBase.filter((x) => x.id === '2330').map((x) => x.shares), [500, 1500], '面板拿得到原本的各批');
  assert.equal(sync.mybroker.positions['2330'], 2000);
});

test('分批股數加總對不上：仍然存檔，回報差幾股，這檔繼續標成本待確認', async () => {
  const r = await call(COST, { body: { id: '2330', lots: [{ date: '2026-01-02', shares: 1000, cost: 500 }, { date: '2026-03-02', shares: 500, cost: 520 }] } });
  assert.equal(r.status, 200);
  assert.equal(r.body.diff, -500);
  assert.equal(r.body.avgCost, null);
  assert.equal((await readJson(cf())).length, 2);
  const { lots } = await holdings();
  assert.equal(lots.find((x) => x.id === '2330').cost, null);
  assert.deepEqual(summarizeLots([{ shares: 2500, cost: 1 }], 2000), { shares: 2500, sourceShares: 2000, diff: 500, avgCost: null });
});

test('改用券商資料：分批紀錄照原本的日期、股數、成本逐筆搬過去，兩個檔都備份', async () => {
  const manual = [
    { id: '2330', shares: 500, cost: 500, date: '2026-01-02', note: '第一次買' },
    { id: '2603', shares: 1000, cost: 150, note: '其他券商' },
    { id: '2330', shares: 1500, cost: 620, date: '2026-05-12' },
  ];
  await writeFile(opts.manualFile, JSON.stringify(manual));
  await writeFile(cf(), JSON.stringify([{ id: '0050', shares: 1000, cost: 70, date: '2026-11-01' }]));
  const r = await call(ADOPT, { body: { id: '2330' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.lots, [{ date: '2026-01-02', shares: 500, cost: 500 }, { date: '2026-05-12', shares: 1500, cost: 620 }]);
  assert.deepEqual([r.body.diff, r.body.avgCost], [0, 590]);
  assert.deepEqual(r.body.files, ['portfolio.json', 'portfolio.mybroker-cost.json']);

  assert.deepEqual(await readJson(opts.manualFile), [manual[1]]);
  assert.deepEqual(await readJson(opts.manualFile + '.bak'), manual);
  const cost = await readJson(cf());
  assert.deepEqual(cost.map((x) => [x.id, x.date, x.shares, x.cost]),
    [['0050', '2026-11-01', 1000, 70], ['2330', '2026-01-02', 500, 500], ['2330', '2026-05-12', 1500, 620]], '不合併成一筆');
  assert.match(cost[1].note, /第一次買/, '原本的備註保留');
  assert.ok(existsSync(cf() + '.bak'));

  // 之後不再提示重複，而且 2330 的成本算得出來
  const { lots, notices } = await holdings();
  assert.deepEqual(notices.duplicates, []);
  assert.equal(lots.find((l) => l.id === '2330' && l.source === 'mybroker').cost, 590);
});

test('改用券商資料：沒有日期的那批用今天；手動檔沒有這檔或輸入不對時擋下', async () => {
  await writeFile(opts.manualFile, JSON.stringify([{ id: '2330', shares: 2000, cost: 600 }]));
  const r = await call(ADOPT, { body: { id: '2330' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.lots[0].date, '2026-12-03');
  assert.equal((await call(ADOPT, { body: { id: '2330' } })).status, 409, '已經搬過了');
  assert.equal((await call(ADOPT, { body: { id: '2330', cost: 1 } })).status, 400);
  assert.equal((await call(ADOPT, { body: { id: 'abc' } })).status, 400);
  assert.equal((await call(ADOPT, { body: { id: '0050' }, headers: { 'X-TW-Deck': null } })).status, 403);
});

test('validateCostInput 會統一代號大小寫、把成本四捨五入到小數 4 位', () => {
  assert.deepEqual(validateCostInput({ id: '00632r', lots: [{ date: '2026-12-01', shares: 1, cost: 1.234567 }] }, { today: '2026-12-03' }),
    { id: '00632R', lots: [{ date: '2026-12-01', shares: 1, cost: 1.2346 }] });
  assert.throws(() => validateCostInput(null), EditError);
});
