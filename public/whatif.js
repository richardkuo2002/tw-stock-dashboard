// 假設試算：「如果賣掉 A 若干股、買進 B 若干股」會怎樣，只在畫面上算，不寫回 portfolio.json
//   1. 交易本身：賣出的已實現損益、買賣手續費、證交稅、試算後的現金差額
//   2. 配置變化：試算前後的產業配置、象限配置、Beta、ETF／個股比例（直接呼叫 public/checkup.js 的 computeCheckup）
// 只描述試算結果，不給買賣建議。
//
// 純計算（simulateTrades、compareCheckups、whatifResult）和畫面字串（whatifHtml）不碰 DOM，瀏覽器和 node 測試共用；
// whatifBlock、bindWhatif 給 public/portfolio.js 用。試算的輸入只存在這台瀏覽器的 localStorage。
// 持股只在本機版有，靜態版不會載入這支檔案的畫面。
import { computeCheckup, QUADS, QUAD_NAME, QUAD_COLOR } from './checkup.js';
import { getHistory } from './viz/history.js';

// 和 lib/portfolio.mjs 的 FEES 一樣；/api/portfolio 回應裡有 fees 時以回應為準
export const DEFAULT_FEES = { fee: 0.001425, tax: 0.003, etfTax: 0.001 };
const isEtf = (id) => String(id).startsWith('00');
export const taxRateOf = (id, fees = DEFAULT_FEES) => (isEtf(id) ? fees.etfTax : fees.tax);
const ok = (v) => typeof v === 'number' && Number.isFinite(v);

// 每一檔的現價、名稱、產業：持股優先，再來是快照（snap.stocks：[id, name, industry, pct, value, close]）
export function quoteOf(id, d, snap) {
  const h = d?.holdings?.find((x) => x.id === id);
  const s = snap?.stocks?.find((r) => r[0] === id);
  if (!h && !s) return null;
  const close = ok(h?.close) ? h.close : ok(s?.[5]) ? s[5] : null;
  return { id, name: h?.name ?? s?.[1] ?? id, industry: h?.industry ?? s?.[2] ?? (isEtf(id) ? 'ETF' : '其他'), close, etf: h?.etf ?? isEtf(id) };
}

// trades：[{ side: 'sell'|'buy', id, shares, price }]，price 空白就用現價
// 回傳 { rows, totals, errors, holdings }；holdings 是試算後的持股（市值一律用現價算，和面板上的市值同一個基準）
export function simulateTrades(d, trades = [], { snap = null, fees = d?.fees ?? DEFAULT_FEES } = {}) {
  const pos = new Map((d?.holdings ?? []).map((h) => [h.id, { ...h }]));
  const rows = [], errors = [];
  for (const [i, t] of trades.entries()) {
    const id = String(t?.id ?? '').trim().toUpperCase();
    const shares = Number(t?.shares);
    if (!id && !t?.shares) continue; // 整列空白：略過
    const where = `第 ${i + 1} 列`;
    if (!id) { errors.push({ i, text: `${where}：還沒填代號` }); continue; }
    if (!Number.isInteger(shares) || shares <= 0) { errors.push({ i, text: `${where}（${id}）：股數要是正整數` }); continue; }
    const q = quoteOf(id, d, snap);
    const price = t.price === '' || t.price == null ? q?.close : Number(t.price);
    if (!ok(price) || price <= 0) { errors.push({ i, text: `${where}（${id}）：${q ? '找不到現價，請自己填價格' : '找不到這個代號，請確認或自己填價格'}` }); continue; }
    const amount = shares * price;
    const fee = amount * fees.fee;
    if (t.side === 'sell') {
      const h = pos.get(id);
      if (!h || !(h.shares > 0)) { errors.push({ i, text: `${where}：手上沒有 ${id}，不能賣` }); continue; }
      if (shares > h.shares) { errors.push({ i, text: `${where}（${id}）：只有 ${h.shares} 股，賣不了 ${shares} 股` }); continue; }
      const taxRate = taxRateOf(id, fees);
      const tax = amount * taxRate;
      const costPart = ok(h.costBasis) && h.costBasis > 0 ? h.costBasis * (shares / h.shares) : null;
      const cash = amount - fee - tax;
      rows.push({ i, side: 'sell', id, name: h.name ?? id, shares, price, amount, fee, tax, taxRate, cost: costPart, realized: costPart == null ? null : cash - costPart, cash });
      const left = h.shares - shares;
      if (left > 0) {
        h.shares = left;
        if (ok(h.close)) h.marketValue = left * h.close;
        if (costPart != null) h.costBasis -= costPart;
      } else pos.delete(id);
    } else if (t.side === 'buy') {
      const cash = -(amount + fee);
      rows.push({ i, side: 'buy', id, name: q?.name ?? id, shares, price, amount, fee, tax: 0, taxRate: 0, cost: null, realized: null, cash });
      const h = pos.get(id);
      const close = ok(q?.close) ? q.close : price;
      if (h) {
        h.shares += shares;
        h.marketValue = h.shares * (ok(h.close) ? h.close : close);
        if (ok(h.costBasis)) h.costBasis += amount + fee;
      } else {
        pos.set(id, { id, name: q?.name ?? id, industry: q?.industry ?? (isEtf(id) ? 'ETF' : '其他'), etf: q?.etf ?? isEtf(id), shares, close, marketValue: shares * close, costBasis: amount + fee, added: true });
      }
    }
  }
  const sum = (side, k) => rows.filter((r) => !side || r.side === side).reduce((s, r) => s + (r[k] ?? 0), 0);
  const sells = rows.filter((r) => r.side === 'sell');
  const totals = {
    sellAmount: sum('sell', 'amount'), buyAmount: sum('buy', 'amount'),
    fee: sum(null, 'fee'), tax: sum(null, 'tax'),
    sellNet: sum('sell', 'cash'), buyCost: -sum('buy', 'cash'),
    realized: sells.some((r) => r.realized != null) ? sum('sell', 'realized') : null,
    unknownCost: sells.filter((r) => r.realized == null).map((r) => r.id),
    cash: sum(null, 'cash'),
  };
  return { rows, totals, errors, holdings: [...pos.values()] };
}

// 試算前後兩份 computeCheckup 的結果 → 對照用的數字（任一邊沒有就是 null）
export function compareCheckups(before, after) {
  const beta = (c) => { const x = c?.style.find((s) => s.key === 'beta'); return x?.value != null ? Number(x.value) : null; };
  const etf = (c) => (c ? c.style.find((s) => s.key === 'etf')?.share ?? 0 : null);
  const ind = (c) => new Map((c?.industry.rows ?? []).filter((r) => r.weight > 0).map((r) => [r.name, r.weight]));
  const b = ind(before), a = ind(after);
  const industries = [...new Set([...b.keys(), ...a.keys()])]
    .map((name) => ({ name, before: b.get(name) ?? 0, after: a.get(name) ?? 0 }))
    .map((r) => ({ ...r, diff: r.after - r.before }))
    .sort((x, y) => Math.max(y.before, y.after) - Math.max(x.before, x.after));
  const quad = (c) => c?.quadrant?.shares ?? null;
  // 集中度提醒用「對象」比對（「半導體業」或「台積電（2330）」），百分比變了不算新的
  const subject = (a) => a.split(/ ?佔| 一檔/)[0];
  const alertsB = before?.industry.alerts ?? [], alertsA = after?.industry.alerts ?? [];
  const sb = new Set(alertsB.map(subject)), sa = new Set(alertsA.map(subject));
  return {
    total: { before: before?.total ?? 0, after: after?.total ?? 0 },
    count: { before: before?.count ?? 0, after: after?.count ?? 0 },
    beta: { before: beta(before), after: beta(after) },
    etf: { before: etf(before), after: etf(after) },
    alerts: { before: alertsB, after: alertsA, added: alertsA.filter((a) => !sb.has(subject(a))), cleared: alertsB.filter((a) => !sa.has(subject(a))).map(subject) },
    industries,
    quadrant: quad(before) || quad(after) ? Object.fromEntries(QUADS.map((q) => [q, { before: quad(before)?.[q] ?? null, after: quad(after)?.[q] ?? null }])) : null,
  };
}

// 主要入口：d 是 /api/portfolio 的回應，trades 是使用者輸入，hist／snap 和持股體檢用的一樣（可以是 null）
export function whatifResult(d, trades, hist = null, snap = null) {
  const sim = simulateTrades(d, trades, { snap });
  const before = computeCheckup(d, hist, snap);
  const after = sim.rows.length ? computeCheckup({ ...d, holdings: sim.holdings }, hist, snap) : before;
  return { ...sim, before, after, cmp: compareCheckups(before, after) };
}

// ---------- 畫面（字串） ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const num = (v, d = 0) => (ok(v) ? v.toLocaleString('zh-TW', { minimumFractionDigits: d, maximumFractionDigits: d }) : '--');
const sgn = (v, d = 0) => (ok(v) ? (v > 0 ? '+' : '') + num(v, d) : '--');
const cls = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : 'dim');
const P = (r, d = 1) => (ok(r) ? `${(r * 100).toFixed(d)}%` : '--');
const PP = (r) => (ok(r) ? `${r > 0 ? '+' : ''}${(r * 100).toFixed(1)}` : '--');
const priceText = (v) => (ok(v) ? num(v, v >= 1000 ? 0 : v >= 100 ? 1 : 2) : '');

const priceHint = (q) => (q?.close != null ? `現價 ${priceText(q.close)}` : '價格');

function formHtml(trades, d, snap) {
  const held = (d?.holdings ?? []).filter((h) => h.shares > 0);
  const row = (t, i) => {
    const q = t.id ? quoteOf(String(t.id).toUpperCase(), d, snap) : null;
    const ph = priceHint(q);
    const idInput = t.side === 'sell'
      ? `<select data-wi-f="id"><option value="">選擇持股</option>${held.map((h) => `<option value="${esc(h.id)}"${h.id === t.id ? ' selected' : ''}>${esc(h.id)} ${esc(h.name !== h.id ? h.name : '')}（${num(h.shares)} 股）</option>`).join('')}</select>`
      : `<input data-wi-f="id" list="wi-ids" placeholder="代號，例如 2330" value="${esc(t.id ?? '')}" autocomplete="off">`;
    return `<div class="wi-row ${t.side}" data-wi-i="${i}">
      <span class="wi-side">${t.side === 'sell' ? '賣出' : '買進'}</span>${idInput}
      <input data-wi-f="shares" type="number" min="1" step="1" inputmode="numeric" placeholder="股數" value="${esc(t.shares ?? '')}">
      <input data-wi-f="price" type="number" min="0" step="0.01" inputmode="decimal" placeholder="${esc(ph)}" value="${esc(t.price ?? '')}">
      <button class="wi-x" data-wi="del" title="刪除這一列">✕</button>
    </div>`;
  };
  return `<div class="wi-form">${trades.map(row).join('')}
    <div class="wi-btns"><button data-wi="sell">＋ 賣出一檔</button><button data-wi="buy">＋ 買進一檔</button><button data-wi="clear">清空</button></div>
  </div>`;
}

function tradeTable(r) {
  if (!r.rows.length) return '<p class="dim">填好代號和股數就會即時試算（價格空白＝用現價）。</p>';
  const t = r.totals;
  const body = r.rows.map((x) => `<tr class="${x.side}">
    <td>${x.side === 'sell' ? '賣' : '買'}</td><td><b>${esc(x.id)}</b>${x.name !== x.id ? ` <span class="dim">${esc(x.name)}</span>` : ''}</td>
    <td>${num(x.shares)}</td><td>${priceText(x.price)}</td><td>${num(x.amount)}</td><td>${num(x.fee)}</td>
    <td title="${x.side === 'sell' ? `證交稅率 ${+(x.taxRate * 100).toFixed(2)}%` : '買進不收證交稅'}">${x.side === 'sell' ? num(x.tax) : '--'}</td>
    <td class="${cls(x.realized)}" title="${x.side === 'sell' ? (x.cost == null ? '成本待確認，無法計算' : `賣出淨得 ${num(x.cash)} − 這些股數的成本（含買進手續費）${num(x.cost)}`) : ''}">${x.side === 'sell' ? (x.cost == null ? '<span class="dim">成本待確認</span>' : sgn(x.realized)) : '--'}</td>
    <td class="${cls(x.cash)}">${sgn(x.cash)}</td></tr>`).join('');
  return `<table class="wi-t">
    <thead><tr><th></th><th>代號</th><th>股數</th><th>價格</th><th>成交金額</th><th>手續費</th><th>證交稅</th><th>已實現損益</th><th>現金變化</th></tr></thead>
    <tbody>${body}</tbody>
    <tfoot><tr><td></td><td>合計</td><td></td><td></td><td></td><td>${num(t.fee)}</td><td>${num(t.tax)}</td><td class="${cls(t.realized)}">${sgn(t.realized)}</td><td class="${cls(t.cash)}">${sgn(t.cash)}</td></tr></tfoot>
  </table>
  <div class="wi-sum">
    <span>賣出淨得 <b>${num(t.sellNet)}</b></span><span>買進支出 <b>${num(t.buyCost)}</b></span>
    <span>交易成本 <b>${num(t.fee + t.tax)}</b> <small>（手續費 ${num(t.fee)}＋證交稅 ${num(t.tax)}）</small></span>
    <span>現金差額 <b class="${cls(t.cash)}">${sgn(t.cash)}</b> <small>${t.cash > 0 ? '（多出來的現金）' : t.cash < 0 ? '（要另外準備的錢）' : ''}</small></span>
    ${t.unknownCost.length ? `<span class="dim">${esc(t.unknownCost.join('、'))} 成本待確認，已實現損益沒有算進去</span>` : ''}
  </div>`;
}

function compareHtml(c) {
  const line = (name, b, a, diff) => `<tr><td>${name}</td><td>${b}</td><td>→</td><td>${a}</td><td class="dim">${diff}</td></tr>`;
  const betaDiff = c.beta.before != null && c.beta.after != null ? sgn(c.beta.after - c.beta.before, 2) : '';
  const rows = [
    line('總市值（現價）', num(c.total.before), num(c.total.after), sgn(c.total.after - c.total.before)),
    line('檔數', num(c.count.before), num(c.count.after), sgn(c.count.after - c.count.before)),
    line('ETF／個股', `${P(c.etf.before, 0)}／${P(1 - c.etf.before, 0)}`, `${P(c.etf.after, 0)}／${P(1 - c.etf.after, 0)}`, `ETF ${PP(c.etf.after - c.etf.before)} 個百分點`),
    line('Beta（相對大盤）', c.beta.before?.toFixed(2) ?? '--', c.beta.after?.toFixed(2) ?? '--', betaDiff),
    line('集中度提醒', `${c.alerts.before.length} 項`, `${c.alerts.after.length} 項`, ''),
  ].join('');
  const shown = c.industries.slice(0, 8);
  const max = Math.max(...shown.map((r) => Math.max(r.before, r.after)), 0.01);
  const ind = shown.map((r) => `<div class="wi-ind" title="${esc(`${r.name}：${P(r.before)} → ${P(r.after)}`)}">
    <span class="nm">${esc(r.name)}</span>
    <span class="tr"><span class="b" style="width:${(r.before / max * 100).toFixed(1)}%"></span><span class="a" style="width:${(r.after / max * 100).toFixed(1)}%"></span></span>
    <span class="v">${P(r.before, 0)} → ${P(r.after, 0)}</span><span class="d ${Math.abs(r.diff) < 0.0005 ? 'dim' : r.diff > 0 ? 'more' : 'less'}">${Math.abs(r.diff) < 0.0005 ? '' : PP(r.diff)}</span></div>`).join('');
  const stack = (k) => QUADS.filter((q) => c.quadrant[q][k] > 0).map((q) => `<span style="width:${(c.quadrant[q][k] * 100).toFixed(2)}%;background:${QUAD_COLOR[q]}" title="${QUAD_NAME[q]} ${P(c.quadrant[q][k])}"></span>`).join('');
  const quad = c.quadrant
    ? `<div class="wi-q"><label>前</label><div class="ck-stack">${stack('before')}</div><label>後</label><div class="ck-stack">${stack('after')}</div></div>
       <div class="wi-qleg">${QUADS.map((q) => `<span><i style="background:${QUAD_COLOR[q]}"></i>${QUAD_NAME[q]} ${P(c.quadrant[q].before, 0)} → ${P(c.quadrant[q].after, 0)}</span>`).join('')}</div>`
    : '<p class="dim">輪動圖的產業資料還沒準備好，象限配置先略過</p>';
  return `<div class="wi-cmp">
    <div class="wi-col"><div class="pf-h">整體</div><table class="wi-kv">${rows}</table>
      ${c.alerts.added.map((a) => `<p class="ck-alert">⚠ 試算後新增：${esc(a)}</p>`).join('')}
      ${c.alerts.cleared.length ? `<p class="wi-ok">✓ 試算後解除：${esc(c.alerts.cleared.join('、'))} 的集中度提醒</p>` : ''}</div>
    <div class="wi-col"><div class="pf-h">產業配置 <span class="ck-sub">淡色＝試算前 · 亮色＝試算後 · 右邊是百分點變化</span></div>${ind}</div>
    <div class="wi-col"><div class="pf-h">象限配置 <span class="ck-sub">ETF 不算在內</span></div>${quad}</div>
  </div>`;
}

export function whatifOut(r) {
  return `${r.errors.map((e) => `<p class="wi-err">⚠ ${esc(e.text)}</p>`).join('')}${tradeTable(r)}${r.rows.length && r.before ? compareHtml(r.cmp) : ''}`;
}

// 收合時也看得到的一行摘要
export function whatifHead(r) {
  return r.rows.length
    ? `${r.rows.length} 筆 · 現金差額 <b class="${cls(r.totals.cash)}">${sgn(r.totals.cash)}</b>${r.totals.realized != null ? ` · 已實現 <b class="${cls(r.totals.realized)}">${sgn(r.totals.realized)}</b>` : ''}`
    : '<span class="dim">賣掉哪檔、改買哪檔，先試算看看，不會改到持股檔</span>';
}

export function whatifHtml(d, trades, r, { open = false, snap = null } = {}) {
  if (!d?.holdings?.length) return '';
  const head = whatifHead(r);
  const ids = (snap?.stocks ?? []).map((s) => `<option value="${esc(s[0])}">${esc(s[1])}</option>`).join('');
  return `<details class="wi"${open ? ' open' : ''}>
    <summary><span class="pf-h">假設試算</span><span class="wi-head">${head}</span><span class="wi-tg">${open ? '收合 ▴' : '展開 ▾'}</span></summary>
    <div class="wi-body">
      ${formHtml(trades, d, snap)}
      <datalist id="wi-ids">${ids}</datalist>
      <div class="wi-out">${whatifOut(r)}</div>
      <div class="ck-foot">ⓘ 只是試算，不會寫回 portfolio.json；輸入只存在這台瀏覽器。手續費 ${+(((d.fees ?? DEFAULT_FEES).fee) * 100).toFixed(4)}%（買賣各一次）、證交稅 ${+(((d.fees ?? DEFAULT_FEES).tax) * 100).toFixed(2)}%（00 開頭 ETF ${+(((d.fees ?? DEFAULT_FEES).etfTax) * 100).toFixed(2)}%），未計券商折扣與最低手續費。已實現損益＝賣出淨得−那些股數的平均成本（含買進手續費）。試算後的配置一律用現價算市值；只描述結果，不是買賣建議。</div>
    </div>
  </details>`;
}

// ---------- 給 public/portfolio.js 用 ----------
const KEY = 'tw-deck-whatif';
const blank = () => [{ side: 'sell', id: '', shares: '', price: '' }, { side: 'buy', id: '', shares: '', price: '' }];
let state = (() => {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (s && Array.isArray(s.trades)) return { open: Boolean(s.open), trades: s.trades.length ? s.trades : blank() };
  } catch {}
  return { open: false, trades: blank() };
})();
let lastD = null, lastSnap = null;
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch {} };
const result = () => whatifResult(lastD, state.trades, getHistory(), lastSnap);

export function whatifBlock(d, snap) {
  injectStyle();
  lastD = d; lastSnap = snap ?? null;
  return whatifHtml(d, state.trades, result(), { open: state.open, snap: lastSnap });
}

// 重畫整個區塊（加列、刪列、清空時用）；打字時只重畫結果，輸入框不動
function redraw(el, full) {
  const det = el.closest('details.wi');
  if (!det || !lastD) return;
  if (full) { det.outerHTML = whatifBlock(lastD, lastSnap); return; }
  const r = result();
  det.querySelector('.wi-out').innerHTML = whatifOut(r);
  det.querySelector('.wi-head').innerHTML = whatifHead(r);
}

export function bindWhatif(root) {
  if (root.__wiBound) return;
  root.__wiBound = true;
  root.addEventListener('toggle', (e) => {
    const el = e.target;
    if (!el?.matches?.('details.wi')) return;
    state.open = el.open; save();
    const tg = el.querySelector('.wi-tg');
    if (tg) tg.textContent = state.open ? '收合 ▴' : '展開 ▾';
  }, true);
  // 打字、選持股時只重畫結果和摘要，輸入框不動（焦點和游標位置都保留）
  root.addEventListener('input', (e) => {
    const inp = e.target.closest?.('.wi [data-wi-f]');
    if (!inp) return;
    const row = inp.closest('[data-wi-i]');
    const t = state.trades[Number(row.dataset.wiI)];
    if (!t) return;
    t[inp.dataset.wiF] = inp.value;
    save();
    if (inp.dataset.wiF === 'id') {
      const q = quoteOf(inp.value.trim().toUpperCase(), lastD, lastSnap);
      row.querySelector('[data-wi-f="price"]').placeholder = priceHint(q);
    }
    redraw(inp, false);
  });
  root.addEventListener('click', (e) => {
    const b = e.target.closest?.('.wi [data-wi]');
    if (!b) return;
    e.stopPropagation();
    const act = b.dataset.wi;
    if (act === 'sell' || act === 'buy') state.trades.push({ side: act, id: '', shares: '', price: '' });
    else if (act === 'clear') state.trades = blank();
    else if (act === 'del') {
      state.trades.splice(Number(b.closest('[data-wi-i]').dataset.wiI), 1);
      if (!state.trades.length) state.trades = blank();
    }
    save();
    redraw(b, true);
  }, true);
}

function injectStyle() {
  if (typeof document === 'undefined' || document.getElementById('wi-style')) return;
  const st = document.createElement('style');
  st.id = 'wi-style';
  st.textContent = `
.wi { flex: none; border: 1px solid var(--pf-line, #18263a); border-left: 2px solid var(--amber, #ffc857); background: linear-gradient(90deg, rgba(255,200,87,.05), transparent 60%); }
.wi[open] { max-height: 60%; overflow: auto; scrollbar-width: thin; scrollbar-color: var(--pf-line2, #233752) transparent; }
.wi summary { position: sticky; top: 0; z-index: 1; background: rgba(8,12,22,.97); list-style: none; cursor: pointer; display: flex; align-items: center; gap: 10px; padding: 3px 8px; font-size: 11px; }
.wi summary::-webkit-details-marker { display: none; }
.wi summary:hover .wi-tg { color: var(--cyan, #3ee8ff); }
.wi-head { flex: 1; min-width: 0; color: #b9c7da; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wi-tg { color: var(--dim, #5f7590); font-size: 10px; }
.wi-body { display: grid; grid-template-columns: minmax(300px, 360px) minmax(0, 1fr); gap: 8px 14px; padding: 4px 10px 6px; align-items: start; }
.wi-form { display: flex; flex-direction: column; gap: 3px; }
.wi-row { display: grid; grid-template-columns: 30px minmax(0, 1fr) 76px 84px 20px; gap: 4px; align-items: center; }
.wi-side { font-size: 10.5px; text-align: center; border: 1px solid; padding: 1px 0; }
.wi-row.sell .wi-side { color: var(--down, #20d68a); } .wi-row.buy .wi-side { color: var(--up, #ff4d5e); }
.wi input, .wi select { min-width: 0; font: 11px var(--mono, monospace); color: #eaf3ff; background: rgba(6,10,18,.8); border: 1px solid var(--pf-line2, #233752); padding: 2px 4px; height: 22px; box-sizing: border-box; }
.wi input:focus, .wi select:focus { outline: none; border-color: var(--cyan, #3ee8ff); }
.wi-x, .wi-btns button { font: 10px var(--mono, monospace); color: var(--dim, #5f7590); background: transparent; border: 1px solid var(--pf-line2, #233752); cursor: pointer; padding: 1px 6px; }
.wi-x { padding: 0; height: 22px; } .wi-x:hover, .wi-btns button:hover { color: var(--cyan, #3ee8ff); border-color: var(--cyan, #3ee8ff); }
.wi-btns { display: flex; gap: 4px; margin-top: 2px; }
.wi-out { min-width: 0; display: flex; flex-direction: column; gap: 5px; }
.wi-out p { margin: 0; font: 11px/1.5 var(--sans, sans-serif); }
.wi-out p.dim { color: var(--dim, #5f7590); } .wi-err { color: var(--amber, #ffc857); }
.wi-t { width: 100%; border-collapse: collapse; font-size: 10.5px; white-space: nowrap; }
.wi-t th { color: var(--dim, #5f7590); font-weight: 400; font-size: 10px; text-align: right; padding: 1px 5px; border-bottom: 1px solid var(--pf-line2, #233752); }
.wi-t td { text-align: right; padding: 1px 5px; border-bottom: 1px solid rgba(24,38,58,.6); }
.wi-t th:nth-child(-n+2), .wi-t td:nth-child(-n+2) { text-align: left; }
.wi-t tr.sell td:first-child { color: var(--down, #20d68a); } .wi-t tr.buy td:first-child { color: var(--up, #ff4d5e); }
.wi-t tfoot td { color: #eaf3ff; border-bottom: 0; }
.wi-sum { display: flex; flex-wrap: wrap; gap: 3px 16px; font-size: 11px; color: var(--dim, #5f7590); }
.wi-sum b { color: #eaf3ff; font-size: 12.5px; font-weight: 600; } .wi-sum small { font-size: 10px; }
.wi-sum b.up { color: var(--up, #ff4d5e); } .wi-sum b.down { color: var(--down, #20d68a); }
.wi-cmp { grid-column: 1 / -1; display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 8px 14px; border-top: 1px solid var(--pf-line, #18263a); padding-top: 5px; }
.wi-col { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.wi-col .pf-h { white-space: nowrap; min-width: 0; }
.wi-col p.wi-ok { margin: 0; font: 11px/1.5 var(--sans, sans-serif); color: #9fb3cc; }
.wi-col p.ck-alert { margin: 0; font: 11px/1.5 var(--sans, sans-serif); color: var(--amber, #ffc857); }
.wi-kv { border-collapse: collapse; font-size: 11px; }
.wi-kv td { padding: 1px 6px 1px 0; white-space: nowrap; } .wi-kv td:first-child { color: var(--dim, #5f7590); } .wi-kv td:nth-child(4) { color: #eaf3ff; font-weight: 600; }
.wi-ind { display: grid; grid-template-columns: 84px 1fr 86px 38px; gap: 6px; align-items: center; font-size: 10.5px; }
.wi-ind .nm { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wi-ind .tr { position: relative; height: 9px; background: var(--pf-line, #18263a); }
.wi-ind .tr span { position: absolute; left: 0; }
.wi-ind .b { top: 0; height: 4px; background: rgba(166,139,255,.55); }
.wi-ind .a { bottom: 0; height: 4px; background: var(--cyan, #3ee8ff); box-shadow: 0 0 4px rgba(62,232,255,.4); }
.wi-ind .v { color: var(--dim, #5f7590); text-align: right; white-space: nowrap; }
.wi-ind .d { text-align: right; } .wi-ind .d.more { color: var(--amber, #ffc857); } .wi-ind .d.less { color: #9fb3cc; }
.wi-q { display: grid; grid-template-columns: 16px 1fr; gap: 3px 6px; align-items: center; font-size: 10px; color: var(--dim, #5f7590); }
.wi-q .ck-stack { display: flex; height: 10px; background: var(--pf-line, #18263a); }
.wi-q .ck-stack span { height: 100%; }
.wi-qleg { display: grid; grid-template-columns: 1fr 1fr; gap: 2px 10px; font-size: 10.5px; }
.wi-qleg i { display: inline-block; width: 7px; height: 7px; margin-right: 5px; }
.wi .ck-foot { grid-column: 1 / -1; font-size: 10px; color: var(--dim, #5f7590); border-top: 1px solid var(--pf-line, #18263a); padding-top: 3px; }
.wi .ck-sub { color: var(--dim, #5f7590); font: 400 9.5px var(--mono, monospace); letter-spacing: 0; }
`;
  document.head.append(st);
}
