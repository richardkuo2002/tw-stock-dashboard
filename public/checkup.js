// 持股體檢：把「我的持股」放到整個市場裡看，回答三個問題（都以市值加權）：
//   1. 產業配置：錢押在哪些產業、和大盤比是多押還是少押，有沒有單一產業／單一個股佔太重
//   2. 象限配置：持股所屬產業落在輪動圖（RRG）哪個象限，各佔多少錢
//   3. 攻守屬性：持股相對大盤的 beta、ETF 與個股比例、電子與非電子比例
// 每一項只描述現況，不給買賣建議。
//
// 純計算（computeCheckup）和畫面字串（checkupHtml）都不碰 DOM，瀏覽器和 node 測試共用；
// 只有 checkupBlock、bindCheckup 給 public/portfolio.js 用。
// 資料：/api/portfolio 的回應（holdings、industries）、全市場歷史資料（/api/history，欄位見 docs/history-data.md）、
// 歷史資料還沒好時改用快照的產業成交值當大盤。持股只在本機版有，靜態版不會載入這支檔案的畫面。
import { getHistory } from './viz/history.js';

export const INDUSTRY_LIMIT = 0.4; // 單一產業佔持股市值超過這個比例就提醒
export const STOCK_LIMIT = 0.25; // 單一個股（不含 ETF）超過這個比例就提醒
export const OVER_PP = 0.1; // 比大盤多 10 個百分點以上……
export const OVER_RATIO = 1.5; // ……而且是大盤的 1.5 倍以上，算明顯超配
export const UNDER_MARKET_MIN = 0.08; // 大盤裡佔 8% 以上的產業……
export const UNDER_RATIO = 0.3; // ……手上不到大盤的三成，算明顯低配
export const QUAD_MAJORITY = 0.5; // 某象限過半才說「整體動能……」
export const BETA_MIN_DAYS = 40; // beta 至少要有幾天的日報酬
export const BETA_MIN_COVER = 0.5; // 有日報酬的個股至少要佔持股市值這個比例才算 beta
export const BETA_HIGH = 1.15;
export const BETA_LOW = 0.85;
export const ELECTRONIC_RE = /電子|半導體|電腦|光電|通信網路|資訊服務/;

export const QUADS = ['leading', 'weakening', 'lagging', 'improving'];
export const QUAD_NAME = { leading: '領先', weakening: '轉弱', lagging: '落後', improving: '改善' };
export const QUAD_COLOR = { leading: '#ff4d5e', weakening: '#ffb84c', lagging: '#20d68a', improving: '#5caaff' };
const QUAD_MOOD = {
  leading: '整體比大盤強，動能也還在加速',
  weakening: '整體還比大盤強，但動能正在降溫',
  lagging: '整體走勢比大盤弱，動能也還沒回來',
  improving: '整體還比大盤弱，但動能正在回升',
};
const quadOf = (x, y) => (x >= 100 ? (y >= 100 ? 'leading' : 'weakening') : (y >= 100 ? 'improving' : 'lagging'));
const ok = (v) => typeof v === 'number' && Number.isFinite(v);
const P = (r, d = 0) => `${(r * 100).toFixed(d)}%`;
const CN = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
// 0.62 → 「六成」；接近全部時說「幾乎全部」
export function fracText(r) {
  const n = Math.round(r * 10);
  if (n >= 10) return r >= 0.995 ? '全部' : '幾乎全部';
  if (n <= 0) return '不到一成';
  return `${CN[n]}成`;
}
const label = (h) => (h.name && h.name !== h.id ? `${h.name}（${h.id}）` : h.id);

// 大盤各產業的份量：優先用歷史資料的近 20 日平均成交值（四碼一般股，不含 ETF），沒有就用快照今天的產業成交值
export function marketWeights(hist, snap) {
  const m = new Map();
  let basis = null;
  const f = hist?.stockFields ?? [];
  const iInd = f.indexOf('ind'), iVal = f.indexOf('avgVal20') >= 0 ? f.indexOf('avgVal20') : f.indexOf('val');
  if (iInd >= 0 && iVal >= 0 && hist.stocks?.length) {
    for (const r of hist.stocks) if (ok(r[iVal]) && r[iVal] > 0) m.set(r[iInd], (m.get(r[iInd]) ?? 0) + r[iVal]);
    basis = f[iVal] === 'avgVal20' ? '近 20 日平均成交值' : '今天成交值';
  } else if (snap?.industries?.length) {
    for (const x of snap.industries) if (ok(x.value) && x.value > 0) m.set(x.name, (m.get(x.name) ?? 0) + x.value);
    basis = '今天成交值';
  }
  const total = [...m.values()].reduce((s, v) => s + v, 0);
  if (!total) return null;
  return { basis, weights: new Map([...m].map(([k, v]) => [k, v / total])) };
}

// ---------- 1. 產業配置 ----------
function industryPart(priced, total, market) {
  const stocks = priced.filter((h) => !h.etf);
  const etfValue = priced.filter((h) => h.etf).reduce((s, h) => s + h.marketValue, 0);
  const stockValue = total - etfValue;
  const byInd = new Map();
  for (const h of stocks) byInd.set(h.industry || '其他', (byInd.get(h.industry || '其他') ?? 0) + h.marketValue);

  // 長條：持股有的產業（佔全部持股），加上大盤份量大但手上沒有的產業；和大盤比的是「個股部位裡的比例」
  const rows = [...byInd].map(([name, v]) => ({ name, weight: v / total, stockWeight: stockValue ? v / stockValue : 0, market: market?.weights.get(name) ?? (market ? 0 : null) }));
  if (market) {
    for (const [name, mw] of market.weights) if (!byInd.has(name) && name !== '其他' && mw >= UNDER_MARKET_MIN) rows.push({ name, weight: 0, stockWeight: 0, market: mw });
  }
  rows.sort((a, b) => b.weight - a.weight || (b.market ?? 0) - (a.market ?? 0));

  const over = [], under = [];
  if (market && stockValue > 0) {
    for (const r of rows) {
      if (r.name === '其他') continue;
      if (r.stockWeight - r.market >= OVER_PP && (r.market === 0 || r.stockWeight / r.market >= OVER_RATIO)) { r.tilt = 'over'; over.push(r); }
      else if (r.market >= UNDER_MARKET_MIN && r.stockWeight <= r.market * UNDER_RATIO) { r.tilt = 'under'; under.push(r); }
    }
  }

  const alerts = [];
  for (const r of rows) {
    if (r.name !== '其他' && r.weight > INDUSTRY_LIMIT) alerts.push(`「${r.name}」佔持股市值 ${P(r.weight)}，超過${fracText(INDUSTRY_LIMIT)}：這個產業的消息會明顯牽動整體損益`);
  }
  for (const h of stocks) {
    const w = h.marketValue / total;
    if (w > STOCK_LIMIT) alerts.push(`${label(h)} 一檔就佔 ${P(w)}，超過 ${P(STOCK_LIMIT)}：它自己的漲跌對整體影響很大`);
  }

  let text;
  if (!stockValue) text = '持股都是 ETF，產業分散交給 ETF 的成分股，這裡不另外比較';
  else if (!market) text = '大盤的產業資料還沒準備好，暫時只列出自己的產業比例';
  else if (!over.length && !under.length) text = '個股部位的產業比例和大盤差不多，沒有特別偏重哪個產業';
  else {
    const parts = [];
    if (over.length) parts.push(`比大盤多押：${over.slice(0, 3).map((r) => `${r.name}（手上 ${P(r.stockWeight)}／大盤 ${P(r.market)}）`).join('、')}`);
    if (under.length) parts.push(`大盤份量大、手上很少：${under.slice(0, 3).map((r) => `${r.name}（手上 ${P(r.stockWeight)}／大盤 ${P(r.market)}）`).join('、')}`);
    text = parts.join('；');
  }
  return { rows, over, under, alerts, text, etfShare: etfValue / total, basis: market?.basis ?? null };
}

// ---------- 2. 象限配置（用所屬產業的象限） ----------
function quadrantPart(priced, total, hist) {
  const quadOfInd = new Map();
  for (const d of hist?.industries ?? []) {
    const q = QUADS.includes(d.quadrant) ? d.quadrant : ok(d.rsRatio) && ok(d.rsMomentum) ? quadOf(d.rsRatio, d.rsMomentum) : null;
    if (q) quadOfInd.set(d.name, q);
  }
  if (!quadOfInd.size) return null;
  const value = Object.fromEntries(QUADS.map((q) => [q, 0]));
  const members = Object.fromEntries(QUADS.map((q) => [q, new Set()]));
  let covered = 0;
  for (const h of priced) {
    if (h.etf) continue;
    const q = quadOfInd.get(h.industry);
    if (!q) continue;
    value[q] += h.marketValue; covered += h.marketValue; members[q].add(h.industry);
  }
  if (!covered) return { covered: 0, cover: 0, shares: null, text: '持股所屬的產業目前都沒有輪動資料（ETF 不算在內），這項略過' };
  const shares = Object.fromEntries(QUADS.map((q) => [q, value[q] / covered]));
  const top = QUADS.reduce((a, b) => (shares[b] > shares[a] ? b : a));
  const text = shares[top] >= QUAD_MAJORITY
    ? `${fracText(shares[top])}資金在「${QUAD_NAME[top]}」象限的產業，${QUAD_MOOD[top]}`
    : `資金分散在幾個象限，最多的是「${QUAD_NAME[top]}」（${P(shares[top])}），沒有一面倒`;
  return { covered, cover: covered / total, shares, top, members: Object.fromEntries(QUADS.map((q) => [q, [...members[q]]])), text };
}

// ---------- 3. 攻守屬性 ----------
// 持股（有日報酬的個股，依市值加權）相對加權指數的 beta
export function portfolioBeta(priced, total, hist) {
  const series = hist?.returns?.series, rdates = hist?.returns?.dates;
  const dates = hist?.dates, close = hist?.benchmark?.close;
  if (!series || !rdates?.length || !dates?.length || !close?.length) return { beta: null, why: '大盤日報酬資料還沒準備好' };
  const used = priced.filter((h) => !h.etf && Array.isArray(series[h.id]) && series[h.id].length === rdates.length);
  const usedValue = used.reduce((s, h) => s + h.marketValue, 0);
  const cover = total ? usedValue / total : 0;
  if (!used.length || cover < BETA_MIN_COVER) return { beta: null, cover, why: `有日報酬資料的個股只佔持股市值 ${P(cover)}（ETF 和成交量較小的個股沒有），資料不夠，不估算` };
  const idx = new Map(dates.map((d, i) => [d, i]));
  const xs = [], ys = [];
  rdates.forEach((d, t) => {
    const i = idx.get(d);
    if (i == null || i < 1 || !ok(close[i]) || !ok(close[i - 1]) || !close[i - 1]) return;
    let r = 0;
    for (const h of used) {
      const v = series[h.id][t];
      if (!ok(v)) return;
      r += (h.marketValue / usedValue) * (v / 10000);
    }
    xs.push(close[i] / close[i - 1] - 1); ys.push(r);
  });
  const n = xs.length;
  if (n < BETA_MIN_DAYS) return { beta: null, cover, n, why: `可以對齊大盤的日子只有 ${n} 天，資料不夠，不估算` };
  const mx = xs.reduce((s, v) => s + v, 0) / n, my = ys.reduce((s, v) => s + v, 0) / n;
  let cov = 0, vx = 0;
  for (let k = 0; k < n; k++) { cov += (xs[k] - mx) * (ys[k] - my); vx += (xs[k] - mx) ** 2; }
  if (!vx) return { beta: null, cover, n, why: '大盤這段期間沒有波動，無法估算' };
  return { beta: cov / vx, cover, n };
}

function stylePart(priced, total, hist, market) {
  const items = [];
  const b = portfolioBeta(priced, total, hist);
  if (b.beta != null) {
    const v = b.beta.toFixed(2);
    const tone = b.beta >= BETA_HIGH ? '偏積極' : b.beta <= BETA_LOW ? '偏保守' : '和大盤差不多';
    const desc = b.beta >= BETA_HIGH ? `波動比大盤大：過去 ${b.n} 個交易日，大盤每漲跌 1%，這些持股平均約漲跌 ${v}%`
      : b.beta <= BETA_LOW ? `波動比大盤溫和：過去 ${b.n} 個交易日，大盤每漲跌 1%，這些持股平均約漲跌 ${v}%`
        : `過去 ${b.n} 個交易日跟著大盤同步漲跌，大盤動 1%，這些持股平均動約 ${v}%`;
    items.push({ key: 'beta', name: 'Beta（相對大盤）', value: v, tone, text: desc, note: b.cover < 0.995 ? `只算有日報酬資料的個股，佔持股市值 ${P(b.cover)}（ETF 和成交量較小的個股不在內）` : '' });
  } else {
    items.push({ key: 'beta', name: 'Beta（相對大盤）', value: null, tone: '略過', text: b.why });
  }

  const etf = priced.filter((h) => h.etf).reduce((s, h) => s + h.marketValue, 0) / total;
  items.push({
    key: 'etf', name: 'ETF／個股', value: `${P(etf)}／${P(1 - etf)}`, share: etf,
    tone: etf >= 0.6 ? '以 ETF 為主' : etf <= 0.1 ? '以個股為主' : '兩者都有',
    text: etf >= 0.6 ? 'ETF 比例高，整體走勢會比較接近它們追蹤的指數，單一公司的影響被分散'
      : etf <= 0.1 ? '幾乎都是個股，整體表現主要看這幾家公司自己'
        : 'ETF 和個股都有，一部分跟著指數走、一部分看個別公司',
  });

  const stocks = priced.filter((h) => !h.etf);
  const sv = stocks.reduce((s, h) => s + h.marketValue, 0);
  if (sv > 0) {
    const e = stocks.filter((h) => ELECTRONIC_RE.test(h.industry ?? '')).reduce((s, h) => s + h.marketValue, 0) / sv;
    const mE = market ? [...market.weights].filter(([k]) => ELECTRONIC_RE.test(k)).reduce((s, [, v]) => s + v, 0) : null;
    const cmp = mE == null ? '' : `（大盤${market.basis}裡電子約佔 ${P(mE)}）`;
    items.push({
      key: 'elec', name: '電子／非電子', value: `${P(e)}／${P(1 - e)}`, share: e,
      tone: mE == null ? (e >= 0.5 ? '電子為主' : '非電子為主') : e - mE >= 0.15 ? '比大盤更偏電子' : mE - e >= 0.15 ? '比大盤少電子' : '和大盤接近',
      text: `個股部位裡電子股佔 ${P(e)}${cmp}${etf > 0 ? '，ETF 不算在內' : ''}`,
    });
  }
  return items;
}

// 主要入口：d 是 /api/portfolio 的回應；hist 是全市場歷史資料（可以是 null）；snap 是快照（可以是 null）
export function computeCheckup(d, hist, snap) {
  const priced = (d?.holdings ?? []).filter((h) => ok(h.marketValue) && h.marketValue > 0);
  const total = priced.reduce((s, h) => s + h.marketValue, 0);
  if (!total) return null;
  const market = marketWeights(hist, snap);
  return {
    total, count: priced.length,
    industry: industryPart(priced, total, market),
    quadrant: quadrantPart(priced, total, hist),
    style: stylePart(priced, total, hist, market),
    historyReady: Boolean(hist && (!hist.status || hist.status.ready)),
  };
}

// ---------- 畫面（字串） ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const BARS = 8;

// 收合時也看得到的一行摘要
export function headline(c) {
  if (!c) return '';
  const parts = [];
  const big = c.industry.rows.find((r) => r.weight > 0);
  if (big) parts.push(`最大產業 ${big.name} ${P(big.weight)}`);
  if (c.quadrant?.shares) parts.push(`${P(c.quadrant.shares[c.quadrant.top])} 在${QUAD_NAME[c.quadrant.top]}`);
  const beta = c.style.find((x) => x.key === 'beta');
  if (beta?.value) parts.push(`Beta ${beta.value}`);
  const warn = c.industry.alerts.length;
  return `${parts.map(esc).join(' · ')}${warn ? ` <b class="ck-warn">⚠ ${warn} 項集中度提醒</b>` : ''}`;
}

function industryHtml(p) {
  const shown = p.rows.slice(0, BARS);
  const rest = p.rows.slice(BARS).filter((r) => r.weight > 0);
  const max = Math.max(...shown.map((r) => Math.max(r.weight, r.market ?? 0)), 0.01);
  const bar = (r) => {
    const tip = `${r.name}：佔全部持股 ${P(r.weight, 1)}${r.market != null ? `；個股部位 ${P(r.stockWeight, 1)}，大盤 ${P(r.market, 1)}` : ''}`;
    return `<div class="ck-bar${r.tilt ? ' ' + r.tilt : ''}" title="${esc(tip)}">
      <span class="nm">${esc(r.name)}${r.tilt === 'over' ? ' <i>超配</i>' : r.tilt === 'under' ? ' <i>低配</i>' : ''}</span>
      <span class="tr"><span class="me" style="width:${(r.weight / max * 100).toFixed(1)}%"></span>${r.market != null ? `<span class="mk" style="left:${(r.market / max * 100).toFixed(1)}%"></span>` : ''}</span>
      <span class="v">${P(r.weight, 1)}</span></div>`;
  };
  return `<div class="ck-col">
    <div class="pf-h">產業配置 <span class="ck-sub">長條＝佔持股市值${p.basis ? ` · 白線＝大盤（${esc(p.basis)}）` : ''}</span></div>
    <div class="ck-bars">${shown.map(bar).join('')}${rest.length ? `<div class="ck-more">另有 ${rest.length} 個產業，合計 ${P(rest.reduce((s, r) => s + r.weight, 0), 1)}</div>` : ''}${p.etfShare > 0 ? `<div class="ck-more">ETF ${P(p.etfShare, 1)}（不分產業，和大盤比較時不算在內）</div>` : ''}</div>
    <p>${esc(p.text)}</p>
    ${p.alerts.map((a) => `<p class="ck-alert">⚠ ${esc(a)}</p>`).join('')}
  </div>`;
}

function quadrantHtml(q) {
  if (!q) return `<div class="ck-col"><div class="pf-h">象限配置</div><p class="dim">輪動圖的產業資料還沒準備好（第一次啟動要先補歷史資料），這項先略過</p></div>`;
  if (!q.shares) return `<div class="ck-col"><div class="pf-h">象限配置</div><p class="dim">${esc(q.text)}</p></div>`;
  const seg = QUADS.filter((k) => q.shares[k] > 0).map((k) => `<span style="width:${(q.shares[k] * 100).toFixed(2)}%;background:${QUAD_COLOR[k]}" title="${esc(`${QUAD_NAME[k]} ${P(q.shares[k], 1)}：${q.members[k].join('、')}`)}"></span>`).join('');
  const leg = QUADS.map((k) => `<div title="${esc(q.members[k].join('、') || '沒有')}"><i style="background:${QUAD_COLOR[k]}"></i><span>${QUAD_NAME[k]}</span><b>${P(q.shares[k])}</b><small>${esc(q.members[k].slice(0, 3).join('、'))}${q.members[k].length > 3 ? '…' : ''}</small></div>`).join('');
  return `<div class="ck-col">
    <div class="pf-h">象限配置 <span class="ck-sub">用所屬產業在輪動圖的位置</span></div>
    <div class="ck-stack">${seg}</div>
    <div class="ck-qleg">${leg}</div>
    <p>${esc(q.text)}</p>
    ${q.cover < 0.995 ? `<p class="dim">只算有輪動資料的個股，佔持股市值 ${P(q.cover)}（ETF 不算在內）</p>` : ''}
  </div>`;
}

function styleHtml(items) {
  return `<div class="ck-col">
    <div class="pf-h">攻守屬性</div>
    ${items.map((x) => `<div class="ck-attr${x.value == null ? ' skip' : ''}"><div><span>${esc(x.name)}</span><b>${esc(x.value ?? '--')}</b><em>${esc(x.tone)}</em></div>
      ${x.share != null ? `<span class="ck-split"><span style="width:${(x.share * 100).toFixed(1)}%"></span></span>` : ''}
      <p>${esc(x.text)}</p>${x.note ? `<p class="dim">${esc(x.note)}</p>` : ''}</div>`).join('')}
  </div>`;
}

export function checkupHtml(c, { open = false } = {}) {
  if (!c) return '';
  return `<details class="ck"${open ? ' open' : ''}>
    <summary><span class="pf-h">持股體檢</span><span class="ck-head">${headline(c)}</span><span class="ck-tg">${open ? '收合 ▴' : '展開 ▾'}</span></summary>
    <div class="ck-body">
      ${industryHtml(c.industry)}${quadrantHtml(c.quadrant)}${styleHtml(c.style)}
      <div class="ck-foot">ⓘ 以市值加權，只描述目前的配置，不是買賣建議${c.historyReady ? '' : ' · 全市場歷史資料還在準備中，部分項目稍後會補上'}</div>
    </div>
  </details>`;
}

// ---------- 給 public/portfolio.js 用 ----------
const KEY = 'tw-deck-checkup-open';
let open = (() => { try { return localStorage.getItem(KEY) === '1'; } catch { return false; } })();

export function checkupBlock(d, snap) {
  injectStyle();
  return checkupHtml(computeCheckup(d, getHistory(), snap), { open });
}

// 記住展開／收合（面板每次重畫時保留）
export function bindCheckup(root) {
  if (root.__ckBound) return;
  root.__ckBound = true;
  root.addEventListener('toggle', (e) => {
    const el = e.target;
    if (!el?.matches?.('details.ck')) return;
    open = el.open;
    const tg = el.querySelector('.ck-tg');
    if (tg) tg.textContent = open ? '收合 ▴' : '展開 ▾';
    try { localStorage.setItem(KEY, open ? '1' : '0'); } catch {}
  }, true);
}

function injectStyle() {
  if (typeof document === 'undefined' || document.getElementById('ck-style')) return;
  const st = document.createElement('style');
  st.id = 'ck-style';
  st.textContent = `
.ck { flex: none; border: 1px solid var(--pf-line, #18263a); border-left: 2px solid var(--violet, #a68bff); background: linear-gradient(90deg, rgba(166,139,255,.05), transparent 60%); }
.ck[open] { max-height: 50%; overflow: auto; scrollbar-width: thin; scrollbar-color: var(--pf-line2, #233752) transparent; }
.ck summary { position: sticky; top: 0; z-index: 1; background: rgba(8,12,22,.97); list-style: none; cursor: pointer; display: flex; align-items: center; gap: 10px; padding: 3px 8px; font-size: 11px; }
.ck summary::-webkit-details-marker { display: none; }
.ck summary:hover .ck-tg { color: var(--cyan, #3ee8ff); }
.ck-head { flex: 1; min-width: 0; color: #b9c7da; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ck-warn { color: var(--amber, #ffc857); font-weight: 500; margin-left: 6px; }
.ck-tg { color: var(--dim, #5f7590); font-size: 10px; }
.ck-body { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 8px 14px; padding: 4px 10px 6px; }
.ck-col .pf-h { white-space: nowrap; min-width: 0; }
.ck-col { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.ck-col p { margin: 0; font: 11px/1.5 var(--sans, sans-serif); color: #dbe7f7; }
.ck-col p.dim { color: var(--dim, #5f7590); font-size: 10.5px; }
.ck-col p.ck-alert { color: var(--amber, #ffc857); }
.ck-sub { color: var(--dim, #5f7590); font: 400 9.5px var(--mono, monospace); letter-spacing: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.ck-bars { display: flex; flex-direction: column; gap: 2px; }
.ck-bar { display: grid; grid-template-columns: 96px 1fr 42px; gap: 6px; align-items: center; font-size: 10.5px; }
.ck-bar .nm { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ck-bar .nm i { font-style: normal; font-size: 9px; padding: 0 2px; border: 1px solid; }
.ck-bar.over .nm i { color: var(--amber, #ffc857); } .ck-bar.under .nm i { color: #9fb3cc; }
.ck-bar .tr { position: relative; height: 7px; background: var(--pf-line, #18263a); }
.ck-bar .me { position: absolute; left: 0; top: 0; bottom: 0; background: linear-gradient(90deg, var(--violet, #a68bff), var(--cyan, #3ee8ff)); box-shadow: 0 0 5px rgba(62,232,255,.35); }
.ck-bar.over .me { background: linear-gradient(90deg, #c9a24a, var(--amber, #ffc857)); }
.ck-bar .mk { position: absolute; top: -2px; bottom: -2px; width: 2px; margin-left: -1px; background: #eaf3ff; opacity: .85; }
.ck-bar .v { text-align: right; color: var(--dim, #5f7590); }
.ck-more { font-size: 10px; color: var(--dim, #5f7590); }
.ck-stack { display: flex; height: 12px; background: var(--pf-line, #18263a); }
.ck-stack span { height: 100%; } .ck-stack span + span { box-shadow: inset 1px 0 0 rgba(6,10,18,.9); }
.ck-qleg { display: grid; grid-template-columns: 1fr 1fr; gap: 2px 10px; font-size: 10.5px; }
.ck-qleg div { display: grid; grid-template-columns: 8px auto auto 1fr; gap: 5px; align-items: center; min-width: 0; }
.ck-qleg i { width: 7px; height: 7px; } .ck-qleg b { color: #eaf3ff; font-weight: 500; }
.ck-qleg small { color: var(--dim, #5f7590); font-size: 9.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ck-attr { display: flex; flex-direction: column; gap: 2px; padding-bottom: 3px; border-bottom: 1px solid rgba(24,38,58,.6); }
.ck-attr > div { display: flex; gap: 8px; align-items: baseline; font-size: 10.5px; }
.ck-attr > div span { color: var(--dim, #5f7590); } .ck-attr > div b { color: #eaf3ff; font-size: 12.5px; font-weight: 600; }
.ck-attr > div em { font-style: normal; font-size: 10px; color: var(--violet, #a68bff); border: 1px solid rgba(166,139,255,.45); padding: 0 4px; }
.ck-attr.skip > div em { color: var(--dim, #5f7590); border-color: var(--pf-line2, #233752); }
.ck-attr.skip p { color: var(--dim, #5f7590); font-size: 10.5px; }
.ck-split { display: block; height: 4px; background: rgba(95,117,144,.45); } .ck-split span { display: block; height: 100%; background: var(--cyan, #3ee8ff); }
.ck-foot { grid-column: 1 / -1; font-size: 10px; color: var(--dim, #5f7590); border-top: 1px solid var(--pf-line, #18263a); padding-top: 3px; }
`;
  document.head.append(st);
}
