// 展示模式的產業篩選（public/viz/filter.js）：網址參數的解析與輸出、股票子集合
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFilter, serializeFilter, validFilter, applyFilter, filterLabel, filterTitle } from '../public/viz/filter.js';

// 快照格式：[id, name, ind, pct, value, close]
const STOCKS = [
  ['2330', '台積電', '半導體業', 1.2, 9e10, 1000],
  ['2454', '聯發科', '半導體業', -0.5, 3e10, 1200],
  ['2308', '台達電', '電子零組件業', 2.1, 2e10, 400],
  ['2882', '國泰金', '金融保險業', 0.3, 1e10, 60],
];
const INDS = [
  { name: '半導體業', pct: 0.8, value: 1.2e11, count: 2 },
  { name: '電子零組件業', pct: 2.1, value: 2e10, count: 1 },
  { name: '金融保險業', pct: 0.3, value: 1e10, count: 1 },
];

test('網址參數：沒有、空字串、all 都是全部產業', () => {
  for (const v of [null, undefined, '', '  ', 'all', ',,']) assert.equal(parseFilter(v).kind, 'all', String(v));
});

test('網址參數：逗號分隔的產業、mine', () => {
  const f = parseFilter('半導體業, 電子零組件業');
  assert.equal(f.kind, 'ind');
  assert.deepEqual([...f.names], ['半導體業', '電子零組件業']);
  assert.equal(parseFilter('mine').kind, 'mine');
});

test('解析後再輸出會得到相同的狀態', () => {
  for (const s of ['', 'mine', '半導體業', '半導體業,金融保險業']) assert.equal(serializeFilter(parseFilter(s)), s);
  assert.equal(serializeFilter({ kind: 'ind', names: new Set() }), '', '清空的選擇不寫進網址');
});

test('網址打錯的產業會被忽略；全部對不上就當作全部產業', () => {
  assert.deepEqual([...validFilter(parseFilter('半導體業,不存在業'), INDS).names], ['半導體業']);
  assert.equal(validFilter(parseFilter('不存在業'), INDS).kind, 'all');
  const cleared = { kind: 'ind', names: new Set() };
  assert.equal(validFilter(cleared, INDS), cleared, '按「清除」的空選擇維持空的');
});

test('只留選定產業的股票與產業', () => {
  const r = applyFilter(STOCKS, INDS, parseFilter('半導體業,金融保險業'));
  assert.deepEqual(r.stocks.map((s) => s[0]), ['2330', '2454', '2882']);
  assert.deepEqual(r.industries.map((i) => i.name), ['半導體業', '金融保險業']);
  assert.deepEqual([...r.names].sort(), ['半導體業', '金融保險業'].sort());
});

test('全部產業時原樣傳回、names 是 null', () => {
  const r = applyFilter(STOCKS, INDS, parseFilter(''));
  assert.equal(r.stocks, STOCKS); assert.equal(r.industries, INDS); assert.equal(r.names, null);
});

test('清空選擇時一檔都沒有', () => {
  const r = applyFilter(STOCKS, INDS, { kind: 'ind', names: new Set() });
  assert.equal(r.stocks.length, 0); assert.equal(r.industries.length, 0);
});

test('只看持股＋自選：依代號篩選，產業跟著股票走', () => {
  const r = applyFilter(STOCKS, INDS, parseFilter('mine'), new Set(['2308', '2882', '9999']));
  assert.deepEqual(r.stocks.map((s) => s[0]), ['2308', '2882']);
  assert.deepEqual(r.industries.map((i) => i.name), ['電子零組件業', '金融保險業']);
  assert.equal(applyFilter(STOCKS, INDS, parseFilter('mine'), new Set()).stocks.length, 0);
});

test('按鈕標籤與提示', () => {
  assert.equal(filterLabel(parseFilter('')), '產業');
  assert.equal(filterLabel(parseFilter('半導體業')), '半導體');
  assert.equal(filterLabel(parseFilter('半導體業,金融保險業')), '產業 ×2');
  assert.equal(filterLabel({ kind: 'ind', names: new Set() }), '產業：未選');
  assert.equal(filterLabel(parseFilter('mine'), true), '持股＋自選');
  assert.equal(filterLabel(parseFilter('mine'), false), '自選股');
  assert.match(filterTitle(parseFilter('半導體業,金融保險業'), false, 3), /半導體業、金融保險業：3 檔/);
  assert.match(filterTitle(parseFilter(''), false, 1959), /全部產業 1959 檔/);
});
