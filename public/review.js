// 每月回顧：給 public/portfolio.js 用的小模組
//   reviewSection(d, rerender)：持股表格上方可收合的區塊；第一次展開才向本機 /api/review 要資料（省 FinMind 額度），
//                              切換月份時再要一次，拿到後呼叫 rerender() 讓面板重畫。
// 成交帳本只在伺服器端用；這裡只拿算好的結果。只在本機 node server.mjs 有效，靜態版沒有持股面板。

const cache = new Map(); // 月份（'' 是預設月份）→ /api/review 的回應
let month = '';
let open = false;
let sig = null;
let loading = null;
let error = '';
let bound = false;
let redraw = null;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const num = (v, d = 0) => (Number.isFinite(v) ? v.toLocaleString('zh-TW', { minimumFractionDigits: d, maximumFractionDigits: d }) : '--');
const sgn = (v, d = 0) => (Number.isFinite(v) ? (v > 0 ? '+' : '') + num(v, d) : '--');
const pct = (r, d = 2) => (Number.isFinite(r) ? sgn(r * 100, d) + '%' : '--');
const cls = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : 'dim');
const price = (v) => (Number.isFinite(v) ? num(v, v >= 1000 ? 0 : v >= 100 ? 1 : 2) : '--');
const monthLabel = (m) => (m ? `${m.slice(0, 4)} 年 ${Number(m.slice(5))} 月` : '');

function injectStyle() {
  if (document.getElementById('rv-style')) return;
  const st = document.createElement('style');
  st.id = 'rv-style';
  st.textContent = `
.rv { flex: none; border: 1px solid var(--line2, #233752); border-radius: 4px; padding: 4px 8px; background: rgba(166,139,255,.05); }
.rv[open] { max-height: 60vh; overflow: auto; }
.rv summary { cursor: pointer; color: #c9b6ff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rv summary b { font-weight: 600; }
.rv-more { margin-left: 6px; color: var(--dim, #5f7590); text-decoration: underline; }
.rv-more::after { content: '點開看當月明細'; } .rv[open] .rv-more::after { content: '收起'; }
.rv-bar { display: flex; align-items: center; gap: 6px; margin: 5px 0 2px; flex-wrap: wrap; }
.rv-bar select, .rv-bar button { background: #0d1726; color: #eaf3ff; border: 1px solid var(--line2, #233752); border-radius: 3px; font: inherit; font-size: 11px; padding: 1px 6px; cursor: pointer; }
.rv-bar button:disabled { opacity: .4; cursor: default; }
.rv-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 6px; margin: 4px 0; }
.rv-card { border: 1px solid rgba(35,55,82,.8); border-radius: 3px; padding: 4px 7px; }
.rv-card label { display: block; color: var(--dim, #5f7590); font-size: 10px; }
.rv-card b { font-size: 14px; font-weight: 600; } .rv-card b:not(.up):not(.down) { color: #eaf3ff; }
.rv-card i { display: block; font-style: normal; color: var(--dim, #5f7590); font-size: 10px; }
.rv h4 { margin: 8px 0 2px; font-size: 11px; font-weight: 600; color: #c9b6ff; }
.rv table { width: 100%; border-collapse: collapse; font-size: 11px; white-space: nowrap; }
.rv th { color: var(--dim, #5f7590); font-weight: 400; font-size: 10px; text-align: right; padding: 2px 5px; border-bottom: 1px solid var(--line2, #233752); }
.rv td { text-align: right; padding: 2px 5px; border-bottom: 1px solid rgba(24,38,58,.6); }
.rv th.l, .rv td.l { text-align: left; }
.rv tfoot td { border-top: 1px solid var(--line2, #233752); border-bottom: 0; } .rv tfoot td:not(.up):not(.down) { color: #eaf3ff; }
.rv .nm { color: var(--dim, #5f7590); margin-left: 5px; font-size: 10.5px; }
.rv .sd { display: inline-block; min-width: 2.4em; text-align: center; border-radius: 2px; font-size: 10px; padding: 0 3px; }
.rv .sd.buy { color: #ff6b7a; border: 1px solid rgba(255,107,122,.5); } .rv .sd.sell { color: #3ddc97; border: 1px solid rgba(61,220,151,.5); }
.rv .src { color: var(--dim, #5f7590); font-size: 10px; margin-left: 4px; }
.rv .na { font-size: 10px; color: var(--amber, #ffc857); }
.rv .est { color: var(--amber, #ffc857); margin-left: 2px; }
.rv-empty { color: var(--dim, #5f7590); padding: 4px 0; }
.rv-notes { margin: 6px 0 2px; padding-left: 16px; color: var(--amber, #ffc857); font-size: 10.5px; white-space: normal; }
.rv-foot { color: var(--dim, #5f7590); font-size: 10.5px; margin-top: 3px; white-space: normal; }
`;
  document.head.appendChild(st);
}

// 持股內容變了（股數、各批）就把快取清掉，下次展開重新要
function signature(d) {
  return JSON.stringify((d.holdings ?? []).map((h) => [h.id, h.shares, (h.lots ?? []).map((l) => [l.date, l.shares])]));
}

function load(m) {
  if (loading) return;
  error = '';
  loading = fetch(`/api/review${m ? `?month=${encodeURIComponent(m)}` : ''}`, { cache: 'no-store' })
    .then(async (r) => {
      const body = await r.json().catch(() => null);
      if (!r.ok || !body?.month) throw new Error(body?.error ?? `HTTP ${r.status}`);
      cache.set(m, body);
      if (!m) { month = body.month; cache.set(body.month, body); }
    })
    .catch((e) => { error = e.message || '讀取失敗'; })
    .finally(() => { loading = null; redraw?.(); });
  redraw?.();
}

function select(m) {
  month = m;
  if (!cache.has(m)) load(m);
  else redraw?.();
}

function bind() {
  if (bound) return;
  bound = true;
  document.addEventListener('toggle', (e) => {
    if (!e.target?.matches?.('details[data-rv]')) return;
    open = e.target.open;
    if (open && !cache.has(month)) load(month);
  }, true);
  document.addEventListener('change', (e) => {
    if (e.target?.matches?.('select[data-rv-month]')) select(e.target.value);
  });
  document.addEventListener('click', (e) => {
    const b = e.target?.closest?.('button[data-rv-step]');
    if (!b || b.disabled) return;
    const list = cache.get(month)?.months ?? [];
    const next = list[list.indexOf(month) + Number(b.dataset.rvStep)];
    if (next) select(next);
  });
}

function summaryText(r) {
  if (!r) return loading ? '讀取中…' : error ? `<span class="na">${esc(error)}</span>` : '';
  const p = r.portfolio;
  const tx = r.taiex ? `加權指數 <b class="${cls(r.taiex.ret)}">${pct(r.taiex.ret)}</b>` : '加權指數 --';
  return `${esc(monthLabel(r.month))}${r.partial ? '（到目前）' : ''}：組合 <b class="${cls(p.ret)}">${pct(p.ret)}</b>　${tx}　已實現 <b class="${cls(r.realized.total)}">${sgn(r.realized.total)}</b>　買賣 ${r.trades.length} 筆`;
}

function tradeTable(r) {
  if (!r.trades.length) return '<div class="rv-empty">這個月沒有買賣紀錄。</div>';
  const rows = r.trades.map((t) => `<tr>
      <td class="l">${esc(t.date.slice(5))}${t.time ? `<span class="nm">${esc(t.time.slice(0, 5))}</span>` : ''}</td>
      <td class="l"><b>${esc(t.id)}</b>${t.name && t.name !== t.id ? `<span class="nm">${esc(t.name)}</span>` : ''}${t.origin === 'manual' ? '<span class="src" title="來自 portfolio.json 的批次日期，不是成交紀錄">手動</span>' : ''}</td>
      <td><span class="sd ${t.side}">${t.side === 'buy' ? '買進' : '賣出'}</span></td>
      <td>${num(t.qty)}</td>
      <td>${price(t.price)}</td>
      <td>${num(t.amount)}</td>
      <td>${num(t.fee)}${t.estimated ? '<span class="est" title="券商沒有給，用公定費率估算">*</span>' : ''}</td>
      <td>${t.side === 'sell' ? num(t.tax) : '--'}</td>
      <td class="${cls(t.net)}">${sgn(t.net)}</td>
      <td class="${cls(t.realized)}" title="${esc(t.realizedNote || (t.costOut != null ? `移動平均成本 ${num(t.costOut)}（含買進手續費）` : ''))}">${t.side !== 'sell' ? '' : t.realized != null ? sgn(t.realized) : '<span class="na">無法計算</span>'}</td>
    </tr>`).join('');
  const sum = (k) => r.trades.reduce((s, t) => s + (t[k] ?? 0), 0);
  return `<table>
    <thead><tr><th class="l">日期</th><th class="l">代號 名稱</th><th>買賣</th><th>股數</th><th>成交價</th><th>成交金額</th><th>手續費</th><th>證交稅</th><th>收付淨額</th><th>已實現損益</th></tr></thead>
    <tbody>${rows}</tbody>
    <tfoot><tr><td class="l" colspan="5">合計 ${r.trades.length} 筆</td><td>${num(sum('amount'))}</td><td>${num(r.realized.fee)}</td><td>${num(r.realized.tax)}</td><td class="${cls(sum('net'))}">${sgn(sum('net'))}</td><td class="${cls(r.realized.total)}">${r.realized.count ? sgn(r.realized.total) : '--'}</td></tr></tfoot>
  </table>`;
}

function stockTable(r) {
  if (!r.stocks.length) return '<div class="rv-empty">這個月沒有持股。</div>';
  const chg = (s) => (s.change ? `<span class="${cls(s.change)}">${sgn(s.change)}</span>` : '<span class="dim">不變</span>');
  const rows = r.stocks.map((s) => `<tr title="${esc(`月初收盤 ${s.startDate ?? '--'} ${price(s.startClose)}　月底收盤 ${s.endDate ?? '--'} ${price(s.endClose)}${s.mismatch ? '\n※ 月初 + 買 − 賣和月底股數對不上（配股、減資、轉入或帳本缺漏）' : ''}`)}">
      <td class="l"><b>${esc(s.id)}</b>${s.name && s.name !== s.id ? `<span class="nm">${esc(s.name)}</span>` : ''}${s.mismatch ? '<span class="est">*</span>' : ''}</td>
      <td>${num(s.startShares)}</td>
      <td>${num(s.endShares)}</td>
      <td>${chg(s)}</td>
      <td>${num(s.startValue)}</td>
      <td>${num(s.endValue)}</td>
      <td class="${cls(s.realized)}">${s.sold ? (s.realized != null ? sgn(s.realized) : '<span class="na">無法計算</span>') : '--'}</td>
      <td class="${cls(s.pnl)}">${s.pnl != null ? sgn(s.pnl) : '<span class="na">缺收盤價</span>'}</td>
    </tr>`).join('');
  const p = r.portfolio;
  return `<table>
    <thead><tr><th class="l">代號 名稱</th><th>月初股數</th><th>月底股數</th><th>增減</th><th>月初市值</th><th>月底市值</th><th>已實現損益</th><th>當月損益</th></tr></thead>
    <tbody>${rows}</tbody>
    <tfoot><tr><td class="l">合計 ${r.stocks.length} 檔</td><td></td><td></td><td></td><td>${num(p.startValue)}</td><td>${num(p.endValue)}</td><td class="${cls(r.realized.total)}">${r.realized.count ? sgn(r.realized.total) : '--'}</td><td class="${cls(p.gain)}">${sgn(p.gain)}</td></tr></tfoot>
  </table>`;
}

function body(r) {
  const months = r.months ?? [r.month];
  const i = months.indexOf(r.month);
  const opts = months.map((m) => `<option value="${esc(m)}" ${m === r.month ? 'selected' : ''}>${esc(monthLabel(m))}</option>`).join('');
  const p = r.portfolio;
  const tx = r.taiex;
  const cards = `<div class="rv-cards">
    <div class="rv-card"><label>組合當月報酬</label><b class="${cls(p.ret)}">${pct(p.ret)}</b><i>損益 ${sgn(p.gain)}</i></div>
    <div class="rv-card"><label>加權指數當月漲跌</label><b class="${cls(tx?.ret)}">${pct(tx?.ret)}</b><i>${tx ? `${num(tx.start, 2)} → ${num(tx.end, 2)}` : '資料暫時抓不到'}</i></div>
    <div class="rv-card"><label>組合 − 加權指數</label><b class="${cls(r.diff)}">${Number.isFinite(r.diff) ? sgn(r.diff * 100, 2) + ' 個百分點' : '--'}</b><i>${Number.isFinite(r.diff) ? (r.diff > 0 ? '比大盤多' : r.diff < 0 ? '比大盤少' : '和大盤一樣') : ''}</i></div>
    <div class="rv-card"><label>已實現損益</label><b class="${cls(r.realized.total)}">${r.realized.count ? sgn(r.realized.total) : '--'}</b><i>${r.realized.count ? `賣出 ${r.realized.count} 筆${r.realized.unknown.length ? '（部分無法計算）' : ''}` : '這個月沒有賣出'}</i></div>
    <div class="rv-card"><label>市值 月初 → 月底</label><b>${num(p.endValue)}</b><i>月初 ${num(p.startValue)}</i></div>
    <div class="rv-card"><label>買進 / 賣出</label><b>${num(p.buy)}</b><i>賣出淨收 ${num(p.sell)}</i></div>
  </div>`;
  const notes = r.notes?.length ? `<ul class="rv-notes">${r.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : '';
  return `<div class="rv-bar">
      <button data-rv-step="1" ${i < months.length - 1 ? '' : 'disabled'} title="上個月">◀</button>
      <select data-rv-month>${opts}</select>
      <button data-rv-step="-1" ${i > 0 ? '' : 'disabled'} title="下個月">▶</button>
      <span class="dim" style="font-size:10.5px">${esc(r.range.start)} ～ ${esc(r.range.end)}${r.partial ? '（月份還沒結束，算到今天）' : ''}${loading ? '　讀取中…' : ''}</span>
    </div>
    ${cards}${notes}
    <h4>當月買賣明細</h4>${tradeTable(r)}
    <h4>持股變化（月初 → 月底）</h4>${stockTable(r)}
    <div class="rv-foot">組合當月報酬用 Modified Dietz 法：當月損益 ＝ 月底市值 − 月初市值 − 買進支出（含手續費）＋ 賣出淨收入（扣手續費、證交稅），再除以「月初市值 ＋ 依剩餘天數加權的買賣金流」，不含股利。市值用月初前最後一個交易日和月底（或今天）的收盤價。已實現損益 ＝ 賣出淨收入 − 移動平均成本（含買進手續費，和面板上的成本算法相同）。加權指數是價格指數，不含息。手續費標 * 的是用公定費率估算。只描述過去的變化，不是投資建議。</div>`;
}

export function reviewSection(d, rerender) {
  if (!d?.holdings) return '';
  injectStyle();
  bind();
  redraw = rerender;
  const s = signature(d);
  if (sig !== null && s !== sig) cache.clear();
  sig = s;
  const r = cache.get(month) ?? null;
  // 快取被清掉時，展開狀態下自動重新要
  if (open && !r && !loading && !error) queueMicrotask(() => load(month));
  const inner = r ? body(r) : `<div class="rv-empty">${loading ? '讀取中…' : error ? `讀取失敗：${esc(error)}` : ''}</div>`;
  return `<details class="rv" data-rv ${open ? 'open' : ''}>
    <summary>📅 每月回顧${r || loading || error ? '：' : ''}${summaryText(r)}<span class="rv-more"></span></summary>
    ${inner}
  </details>`;
}
