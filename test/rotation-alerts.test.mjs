// public/viz/rotation-alerts.js：持股／自選股的輪動警示（假資料，不打網路）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ROTATION_LOOKBACK, rotationAlerts, industryAlert, stockAlert, outlierAlert, transitionTone, lastTransition, alertBadge, alertTitle,
} from '../public/viz/rotation-alerts.js';

// 產業軌跡：[x, y] 依序（舊到新）
const trail = (pairs) => pairs.map(([x, y], k) => ({ date: `2026-11-${String(20 + k).padStart(2, '0')}`, x, y }));
const ind = (name, pairs) => ({ name, trail: trail(pairs), rsRatio: pairs.at(-1)[0], rsMomentum: pairs.at(-1)[1] });

// 領先 → 轉弱（2 天前換），動能連續下降
const SEMI = ind('半導體業', [[101, 102], [102, 101.5], [102.5, 101], [102.6, 100.4], [102.4, 99.8], [102.1, 99.3], [101.8, 99.0]]);
// 轉弱 → 落後（今天換）
const SHIP = ind('航運業', [[101, 99.5], [100.6, 99.2], [100.3, 99.0], [99.8, 98.7]]);
// 落後 → 改善（昨天換）
const BIO = ind('生技醫療業', [[98, 99], [98.2, 99.6], [98.5, 100.2], [98.7, 100.5]]);
// 很久以前換的（超過 N 天）：不提醒
const OLD = ind('鋼鐵工業', [[99, 99], [101, 101], [101.2, 101.3], [101.4, 101.5], [101.5, 101.6], [101.6, 101.7]]);
// 轉弱 → 改善（斜對角）：不提醒
const DIAG = ind('紡織纖維', [[100.5, 99.5], [100.2, 99.8], [99.8, 100.3]]);

function hist() {
  return {
    asOf: '2026-11-26',
    stockFields: ['id', 'name', 'mkt', 'ind', 'close'],
    stocks: [
      ['2330', '台積電', 'twse', '半導體業', 1000],
      ['2603', '長榮', 'twse', '航運業', 200],
      ['4743', '合一', 'tpex', '生技醫療業', 50],
      ['2002', '中鋼', 'twse', '鋼鐵工業', 20],
      ['1402', '遠東新', 'twse', '紡織纖維', 30],
      ['2454', '聯發科', 'twse', '半導體業', 1300],
      ['9999', '平靜', 'twse', '其他', 10],
    ],
    industries: [SEMI, SHIP, BIO, OLD, DIAG],
    stockRrg: {
      dates: ['11-20', '11-21', '11-22', '11-23', '11-24'],
      data: {
        // 中鋼：個股自己昨天從領先掉進轉弱
        2002: [101, 101, 101.2, 100.8, 101.3, 100.4, 101.2, 99.9, 101.0, 99.5],
        // 合一：一直在落後，個股不提醒
        4743: [98, 98, 98.1, 98.2, 98.2, 98.3, 98.3, 98.4, 98.4, 98.5],
      },
    },
    corr: {
      outliers: [
        { id: '2454', name: '聯發科', ind: '半導體業', cluster: 0, clusterLabel: '半導體業', pct: -2.3, clusterMean: 1.2, z: -3.1, direction: 'down-in-up' },
        { id: '1402', name: '遠東新', ind: '紡織纖維', cluster: 3, clusterLabel: '紡織纖維', pct: 1.5, clusterMean: -0.8, z: 2.4, direction: 'up-in-down' },
      ],
    },
  };
}

test('N 預設 3 個交易日', () => assert.equal(ROTATION_LOOKBACK, 3));

test('換象限的方向：往壞的、往好的、斜對角不提醒', () => {
  assert.equal(transitionTone('leading', 'weakening'), 'bad');
  assert.equal(transitionTone('weakening', 'lagging'), 'bad');
  assert.equal(transitionTone('leading', 'lagging'), 'bad');
  assert.equal(transitionTone('lagging', 'improving'), 'good');
  assert.equal(transitionTone('improving', 'leading'), 'good');
  assert.equal(transitionTone('weakening', 'leading'), 'good');
  assert.equal(transitionTone('weakening', 'improving'), null);
  assert.equal(transitionTone('improving', 'weakening'), null);
  assert.equal(transitionTone('leading', 'leading'), null);
});

test('lastTransition 只看最近 N 天，取最後一次', () => {
  const p = (...qs) => qs.map((q) => ({ q }));
  assert.deepEqual(lastTransition(p('leading', 'leading', 'weakening', 'weakening', 'weakening')), { from: 'leading', to: 'weakening', ago: 2 });
  assert.equal(lastTransition(p('leading', 'weakening', 'weakening', 'weakening', 'weakening')), null, '3 天前換的已經超過 N=3 的範圍');
  assert.deepEqual(lastTransition(p('leading', 'weakening', 'lagging')), { from: 'weakening', to: 'lagging', ago: 0 });
  assert.equal(lastTransition(p('leading')), null);
});

test('產業領先→轉弱：警示，說明用白話', () => {
  const a = industryAlert(SEMI);
  assert.equal(a.level, 'warn');
  assert.equal(a.ago, 2);
  assert.equal(a.tag, '產業轉弱');
  assert.equal(a.text, '半導體業 2 天前從領先掉進轉弱：強度還在大盤之上，但動能連續 6 天下降');
});

test('產業轉弱→落後、落後→改善、太久以前與斜對角', () => {
  const s = industryAlert(SHIP);
  assert.equal(s.level, 'warn');
  assert.match(s.text, /^航運業 今天從轉弱掉進落後：強度已經跌到大盤之下，動能也還在往下$/);
  const b = industryAlert(BIO);
  assert.equal(b.level, 'good');
  assert.equal(b.tag, '產業改善');
  assert.match(b.text, /^生技醫療業 昨天從落後進入改善：強度還在大盤之下，但動能連續 3 天上升$/);
  assert.equal(industryAlert(OLD), null);
  assert.equal(industryAlert(DIAG), null);
  assert.equal(industryAlert({ name: '空', trail: [] }), null);
});

test('個股 RRG：只有領先→轉弱才提醒，略過 null', () => {
  const a = stockAlert(hist().stockRrg.data['2002']);
  assert.equal(a.level, 'warn');
  assert.equal(a.ago, 1);
  assert.match(a.text, /^個股本身 昨天從領先掉進轉弱：強度還在大盤之上/);
  assert.equal(stockAlert(hist().stockRrg.data['4743']), null);
  assert.equal(stockAlert([null, null, 101, 101, 101, 99]).ago, 0);
  assert.equal(stockAlert(undefined), null);
  // 改善→領先不屬於個股警示
  assert.equal(stockAlert([99, 101, 101, 101]), null);
});

test('脫隊：直接用 corr.outliers，大家漲它跌是 warn', () => {
  const [down, up] = hist().corr.outliers;
  const a = outlierAlert(down);
  assert.equal(a.level, 'warn');
  assert.equal(a.text, '今天和同群走反方向：半導體群平均 +1.20%，它 −2.30%（大家漲它跌）');
  assert.equal(outlierAlert(up).level, 'good');
  assert.equal(outlierAlert(null), null);
});

test('rotationAlerts：依代號彙整，warn 排前面，沒事的不出現', () => {
  const m = rotationAlerts(hist(), ['2330', '2454', '2603', '4743', '2002', '1402', '9999', '0000']);
  assert.deepEqual([...m.keys()].sort(), ['1402', '2002', '2330', '2454', '2603', '4743']);
  assert.equal(m.get('2330').level, 'warn');
  assert.deepEqual(m.get('2330').items.map((x) => x.kind), ['industry']);
  // 聯發科：產業轉弱＋脫隊
  assert.deepEqual(m.get('2454').items.map((x) => x.kind), ['industry', 'outlier']);
  // 中鋼：產業很久以前換的不算，個股自己轉弱
  assert.deepEqual(m.get('2002').items.map((x) => x.kind), ['stock']);
  // 遠東新：產業斜對角不提醒；大家跌它漲 → good
  assert.equal(m.get('1402').level, 'good');
  assert.equal(m.get('4743').level, 'good');
  assert.equal(rotationAlerts(null, ['2330']).size, 0);
  assert.equal(rotationAlerts(hist(), []).size, 0);
  assert.equal(rotationAlerts({ industries: [] }, ['2330']).size, 0, '欄位不齊也不會丟例外');
});

test('lookback 可以調', () => {
  assert.equal(rotationAlerts(hist(), ['2330'], { lookback: 2 }).size, 0, '2 天前換的，N=2 時不提醒');
});

test('標記與說明：跳脫 HTML、多則換行', () => {
  const a = rotationAlerts(hist(), ['2454']).get('2454');
  const html = alertBadge(a);
  assert.match(html, /class="ra-badge warn"/);
  assert.match(html, /⚠ 產業轉弱·脫隊/);
  assert.equal(alertTitle(a).split('\n').length, 2);
  assert.equal(alertBadge(null), '');
  // 同時有警示和好消息：標記只寫警示那一級，好消息留在說明裡
  const mixed = { level: 'warn', items: [{ level: 'warn', tag: '個股轉弱', text: 'a' }, { level: 'good', tag: '產業領先', text: 'b' }] };
  assert.match(alertBadge(mixed), /⚠ 個股轉弱<\/span>/);
  assert.match(alertBadge(mixed), /title="⚠ a&#10;|title="⚠ a\n↗ b"/);
  assert.match(alertBadge(mixed, { compact: true }), /class="ra-badge warn compact"[^>]*>⚠<\/span>/);
  const evil = { level: 'warn', items: [{ level: 'warn', tag: '<b>', text: '"x"' }] };
  assert.ok(!alertBadge(evil).includes('<b>'));
});
