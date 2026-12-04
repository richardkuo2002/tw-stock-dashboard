// lib/history-long.mjs：解析、日報酬、待補日期、除權息表（全部用假資料，不打網路）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTwseQuotes, parseTpexQuotes } from '../lib/history.mjs';
import {
  buildLongDay, pendingDates, parseTwseExRights, parseTpexExRights, dailyReturn, loadExRights, loadLongDays, longStatus, MAX_DAILY_MOVE,
} from '../lib/history-long.mjs';

// 照 2023-06-15 實際回應的格式縮小（台積電那天除息，漲跌是 X）
const filler = Array.from({ length: 501 }, (_, i) => [`00${i}`, '權證', '1', '1', '1', '--', '--', '--', '--', '', '0.00']);
const twse = {
  stat: 'OK', date: '20230615',
  tables: [
    { title: '價格指數', data: [['發行量加權股價指數', '17,334.98', '+', '96.84', '0.56', '']] },
    { title: '報酬指數', data: [['發行量加權股價報酬指數', '36,269.21', '+', '268.82', '0.75', '']] },
    { fields: ['證券代號', '證券名稱', '成交股數', '成交筆數', '成交金額', '開盤價', '最高價', '最低價', '收盤價', '漲跌(+/-)', '漲跌價差'], data: [
      ['2330', '台積電', '29,868,798', '28,303', '17,618,169,127', '590.00', '593.00', '587.00', '591.00', '<p>X</p>', '0.00'],
      ['2317', '鴻海', '10,000,000', '5,000', '1,040,000,000', '103.50', '104.50', '103.00', '104.00', '<p style= color:red>+</p>', '1.00'],
      ['1101', '台泥', '0', '0', '0', '--', '--', '--', '--', ' ', '0.00'],
      ['0050', '元大台灣50', '1', '1', '1', '1', '1', '1', '1', '+', '0.10'],
      ...filler,
    ] },
  ],
};
const tpex = {
  date: '20230615',
  tables: [{ totalCount: 2, data: [
    ['6488', '環球晶', '516.00', '+4.00', '513.00', '518.00', '513.00', '849,000', '437,529,000'],
    ['3105', '穩懋', '150.00', '除息', '152.00', '153.00', '149.00', '1,000,000', '150,000,000'],
  ] }],
};

test('MI_INDEX 解析：加權指數、報酬指數、開盤價；除息日漲跌是 null；不收 ETF 與沒成交的', () => {
  const tw = parseTwseQuotes(twse, '2023-06-15');
  assert.equal(tw.taiex, 17334.98);
  assert.equal(tw.taiexTR, 36269.21);
  assert.deepEqual(tw.rows.map((r) => r[0]), ['2330', '2317']);
  assert.deepEqual(tw.rows[0], ['2330', '台積電', 0, 591, null, 29868798, 17618169127, 590]);
  assert.equal(tw.rows[1][4], 1);
});

test('精簡格式：id, mkt, open, close, chg, val；名稱另外記；缺櫃買會標 missing', () => {
  const tw = parseTwseQuotes(twse, '2023-06-15');
  const tp = parseTpexQuotes(tpex, '2023-06-15');
  const names = {};
  const day = buildLongDay('2023-06-15', tw, tp, names);
  assert.deepEqual(day.fields, ['id', 'mkt', 'open', 'close', 'chg', 'val']);
  assert.deepEqual(day.rows.find((r) => r[0] === '6488'), ['6488', 1, 513, 516, 4, 437529000]);
  assert.equal(day.rows.find((r) => r[0] === '3105')[4], null, '櫃買除息 → null');
  assert.equal(names['2330'], '台積電');
  assert.deepEqual(day.missing, []);
  assert.deepEqual(buildLongDay('2023-06-15', tw, null, null).missing, ['tpex']);
});

test('待補日期：from 到昨天、跳過週末與休市日與已有的，由新到舊', () => {
  const out = pendingDates({ from: '2026-11-27', today: '2026-12-04', have: new Set(['2026-12-02']), closed: new Set(['2026-11-30']) });
  assert.deepEqual(out, ['2026-12-03', '2026-12-01', '2026-11-27']);
});

test('除權息表解析：民國日期轉西元，只收四碼股票', () => {
  const tw = parseTwseExRights({ stat: 'OK', tables: [{ data: [
    ['112年06月15日', '2330', '台積電', '590.00', '587.25', '2.749820', '息'],
    ['112年06月15日', '0056', '元大高股息', '30.00', '29.00', '1', '息'],
  ] }] });
  assert.deepEqual(tw, [['2023-06-15', '2330', 590, 587.25]]);
  const tp = parseTpexExRights({ tables: [{ data: [['112/07/19', '6488', '環球晶             ', '542.00', '532.50']] }] });
  assert.deepEqual(tp, [['2023-07-19', '6488', 542, 532.5]]);
});

test('含息日報酬：官方漲跌 > 除權息參考價 > 前一天收盤；超過漲跌幅限制的當作無效', () => {
  assert.equal(dailyReturn({ close: 104, chg: 1, prevClose: 103 }).toFixed(4), (1 / 103 * 100).toFixed(4));
  // 台積電 2023-06-15：前一天 590、參考價 587.25、收 591 → 含息 +0.64%，不含息只有 +0.17%
  const withDiv = dailyReturn({ close: 591, chg: null, prevClose: 590, exRef: 587.25 });
  assert.ok(Math.abs(withDiv - (591 / 587.25 - 1) * 100) < 1e-9);
  assert.ok(Math.abs(dailyReturn({ close: 591, chg: null, prevClose: 590 }) - (591 / 590 - 1) * 100) < 1e-9);
  assert.ok(Number.isNaN(dailyReturn({ close: 50, chg: null, prevClose: 100 })), '減資後恢復交易這種跳動不算');
  assert.ok(MAX_DAILY_MOVE > 10);
  assert.ok(Number.isNaN(dailyReturn({ close: NaN, chg: 1, prevClose: 1 })));
});

test('讀檔：日期範圍篩選、除權息 Map、狀態摘要', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hl-'));
  try {
    for (const d of ['2026-12-01', '2026-12-02', '2026-12-03']) {
      await writeFile(join(dir, `${d}.json`), JSON.stringify({ v: 1, date: d, missing: d === '2026-12-02' ? ['tpex'] : [], rows: [] }));
    }
    await writeFile(join(dir, 'closed.json'), '[]');
    await mkdir(join(dir, 'exrights'));
    await writeFile(join(dir, 'exrights', 'twse-2026.json'), JSON.stringify({ rows: [['2026-12-02', '2330', 100, 98]] }));
    const days = await loadLongDays({ dir, from: '2026-12-02' });
    assert.deepEqual(days.map((d) => d.date), ['2026-12-02', '2026-12-03']);
    assert.equal((await loadExRights(dir)).get('2026-12-02 2330'), 98);
    const s = await longStatus({ dir, from: '2026-12-01' });
    assert.equal(s.days, 3);
    assert.equal(s.first, '2026-12-01');
    assert.deepEqual(s.missingTpex, ['2026-12-02']);
    assert.deepEqual(s.exRights, ['twse-2026.json']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
