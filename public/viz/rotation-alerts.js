// 持股／自選股的輪動警示：把輪動圖（RRG）與連動分群的結果，翻成「和我手上這檔有關」的一句話。
// 純計算、不碰 DOM，瀏覽器（本機版與公開版）和 node 測試共用。資料是 history（/api/history 或 data/history.json，欄位見 docs/history-data.md）。
//
// 三種警示：
//   industry：所屬產業最近 ROTATION_LOOKBACK 個交易日內換了象限。
//             往壞的方向（領先→轉弱、轉弱→落後，或從別的象限直接掉進落後）是 warn；
//             往好的方向（落後→改善、改善→領先，或直接回到領先）是 good（畫面上比較不醒目）。
//   outlier ：連動分群判定今天「脫隊」（直接用 history.corr.outliers，判斷規則在 lib/history.mjs）。
//             同群在漲它在跌是 warn，同群在跌它在漲是 good。
//   stock   ：個股自己的 RS-Ratio／RS-Momentum（history.stockRrg，輪動圖下鑽用的資料）最近從領先掉進轉弱，warn。
export const ROTATION_LOOKBACK = 3; // 最近幾個交易日內換過象限才提醒

export const QUAD_NAME = { leading: '領先', weakening: '轉弱', lagging: '落後', improving: '改善' };
export const quadOf = (x, y) => (x >= 100 ? (y >= 100 ? 'leading' : 'weakening') : (y >= 100 ? 'improving' : 'lagging'));
const ok = (v) => v != null && Number.isFinite(v);
const sgn = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(2) + '%';
const shortInd = (n) => n.replace(/(?<!產)(工業|業)$/, '');

// 0 → 今天、1 → 昨天、其他 → N 天前（交易日）
export const agoText = (n) => (n === 0 ? '今天' : n === 1 ? '昨天' : `${n} 天前`);

// points：[{ q, x, y }]，舊到新，最後一點是今天。回傳最近 lookback 天內最後一次換象限（沒有就是 null）
export function lastTransition(points, lookback = ROTATION_LOOKBACK) {
  const n = points.length;
  for (let k = n - 1; k >= Math.max(1, n - lookback); k--) {
    if (points[k].q !== points[k - 1].q) return { from: points[k - 1].q, to: points[k].q, ago: n - 1 - k };
  }
  return null;
}

// 換象限的方向：'bad'、'good'，或 null（轉弱↔改善這種斜對角，不提醒）
export function transitionTone(from, to) {
  if (from === to) return null;
  if (to === 'lagging' || (from === 'leading' && to === 'weakening')) return 'bad';
  if (to === 'leading' || (from === 'lagging' && to === 'improving')) return 'good';
  return null;
}

// 最近動能（y）連續下降／上升幾天（正數＝連升、負數＝連降）
function yStreak(points) {
  let n = 0;
  for (let k = points.length - 1; k > 0; k--) {
    const d = points[k].y - points[k - 1].y;
    if (d === 0) break;
    if (n === 0) n = d > 0 ? 1 : -1;
    else if ((d > 0) === (n > 0)) n += n > 0 ? 1 : -1;
    else break;
  }
  return n;
}

const momWord = (s, down) => (down ? (s <= -2 ? `動能連續 ${-s} 天下降` : s < 0 ? '動能開始下降' : '動能暫時止跌') : (s >= 2 ? `動能連續 ${s} 天上升` : s > 0 ? '動能開始回升' : '動能暫時持平'));

// 一句白話：為什麼這樣算好／壞
function reason(from, to, pts) {
  const s = yStreak(pts);
  switch (to) {
    case 'weakening': return `強度還在大盤之上，但${momWord(s, true)}`;
    case 'lagging': return from === 'weakening' ? `強度已經跌到大盤之下，${s < 0 ? '動能也還在往下' : '動能暫時止跌'}` : '強度和動能都落到大盤之下';
    case 'improving': return `強度還在大盤之下，但${momWord(s, false)}`;
    case 'leading': return `強度站上大盤，${s > 0 ? '動能也在加速' : '動能維持在大盤之上'}`;
    default: return '';
  }
}

const TAG = { weakening: '轉弱', lagging: '落後', improving: '改善', leading: '領先' };

// 產業象限換了 → 警示（沒換或不提醒的方向回傳 null）
export function industryAlert(ind, lookback = ROTATION_LOOKBACK) {
  const pts = (ind?.trail ?? []).filter((p) => ok(p.x) && ok(p.y)).map((p) => ({ ...p, q: quadOf(p.x, p.y) }));
  const t = lastTransition(pts, lookback);
  if (!t) return null;
  const tone = transitionTone(t.from, t.to);
  if (!tone) return null;
  const dir = tone === 'bad' ? '掉進' : '進入';
  return {
    kind: 'industry', level: tone === 'bad' ? 'warn' : 'good', industry: ind.name, from: t.from, to: t.to, ago: t.ago,
    tag: `產業${TAG[t.to]}`,
    text: `${ind.name} ${agoText(t.ago)}從${QUAD_NAME[t.from]}${dir}${QUAD_NAME[t.to]}：${reason(t.from, t.to, pts)}`,
  };
}

// 個股 RRG（[x, y, x, y, …]，舊到新，可能有 null）→ 從領先掉進轉弱才提醒
export function stockAlert(xy, lookback = ROTATION_LOOKBACK) {
  if (!Array.isArray(xy)) return null;
  const pts = [];
  for (let k = 0; k + 1 < xy.length; k += 2) {
    if (!ok(xy[k]) || !ok(xy[k + 1])) { pts.length = 0; continue; } // 只用最後一段連續的資料
    pts.push({ x: xy[k], y: xy[k + 1], q: quadOf(xy[k], xy[k + 1]) });
  }
  const t = lastTransition(pts, lookback);
  if (!t || t.from !== 'leading' || t.to !== 'weakening') return null;
  return {
    kind: 'stock', level: 'warn', from: t.from, to: t.to, ago: t.ago, tag: '個股轉弱',
    text: `個股本身 ${agoText(t.ago)}從領先掉進轉弱：${reason(t.from, t.to, pts)}`,
  };
}

// 連動分群的脫隊紀錄 → 警示
export function outlierAlert(o) {
  if (!o) return null;
  const down = o.direction === 'down-in-up';
  return {
    kind: 'outlier', level: down ? 'warn' : 'good', tag: '脫隊',
    text: `今天和同群走反方向：${o.clusterLabel ? shortInd(o.clusterLabel) + '群' : '同群'}平均 ${sgn(o.clusterMean)}，它 ${sgn(o.pct)}${down ? '（大家漲它跌）' : '（大家跌它漲）'}`,
  };
}

// history 的 stocks 是陣列格式（欄位名稱在 stockFields）：id → 產業
function industryMap(h) {
  const f = h?.stockFields ?? [];
  const iId = f.indexOf('id'), iInd = f.indexOf('ind');
  const m = new Map();
  if (iId < 0 || iInd < 0) return m;
  for (const r of h.stocks ?? []) m.set(String(r[iId]), r[iInd]);
  return m;
}

// 主要入口：ids（持股或自選股代號）→ Map(id → { level: 'warn'|'good', items: [...] })，沒有警示的代號不會出現
// 一檔可能同時有好幾則（例如產業轉弱＋脫隊）；level 取最嚴重的
export function rotationAlerts(h, ids, { lookback = ROTATION_LOOKBACK } = {}) {
  const out = new Map();
  if (!h || !ids?.length) return out;
  const indOf = industryMap(h);
  const indAlert = new Map();
  for (const d of h.industries ?? []) indAlert.set(d.name, industryAlert(d, lookback));
  const outl = new Map((h.corr?.outliers ?? []).map((o) => [String(o.id), o]));
  const srr = h.stockRrg?.data ?? {};
  for (const raw of new Set(ids.map(String))) {
    const items = [indAlert.get(indOf.get(raw)), outlierAlert(outl.get(raw)), stockAlert(srr[raw], lookback)].filter(Boolean);
    if (!items.length) continue;
    items.sort((a, b) => (a.level === b.level ? 0 : a.level === 'warn' ? -1 : 1));
    out.set(raw, { level: items[0].level, items });
  }
  return out;
}

// ---------- 畫面用的小片段（字串，不碰 DOM） ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// 滑鼠移上去看的說明（純文字，多則換行）
export const alertTitle = (a) => (a ? a.items.map((x) => `${x.level === 'warn' ? '⚠' : '↗'} ${x.text}`).join('\n') : '');

// 列表每列的小標記，滑鼠移上去看說明；樣式在 style.css 的 .ra-badge。compact：只有符號（給很窄的欄位）
export function alertBadge(a, { compact = false } = {}) {
  if (!a) return '';
  // 標記上只寫最嚴重那一級的（例如有警示時不混進「產業領先」），其他的在說明裡
  const tags = [...new Set(a.items.filter((x) => x.level === a.level).map((x) => x.tag))].join('·');
  const icon = a.level === 'warn' ? '⚠' : '↗';
  return `<span class="ra-badge ${a.level}${compact ? ' compact' : ''}" title="${esc(alertTitle(a))}" aria-label="輪動警示：${esc(tags)}">${icon}${compact ? '' : ' ' + esc(tags)}</span>`;
}
