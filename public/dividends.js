// 股利與真實報酬：給 public/portfolio.js 用的小模組
//   loadDividends(d, onReady)：持股內容變了才向本機 /api/dividends 要一次，拿到後呼叫 onReady() 讓面板重畫
//   dividendSection(d)       ：表格上方可展開的區塊（每檔與總計的價差損益、已領股利、含息總報酬、報酬率、年化）
//   combineReturns(holdings, items, today)：純計算（測試直接 import 這個函式）
// 只在本機 node server.mjs 有效；靜態版沒有持股面板，也不會載入這個檔案的資料。

let data = null;
let sig = null;
let loading = null;
let open = false;
let toggleBound = false;

const DAY = 86400_000;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const num = (v, d = 0) => (Number.isFinite(v) ? v.toLocaleString('zh-TW', { minimumFractionDigits: d, maximumFractionDigits: d }) : '--');
const sgn = (v, d = 0) => (Number.isFinite(v) ? (v > 0 ? '+' : '') + num(v, d) : '--');
const pct = (r, d = 2) => (Number.isFinite(r) ? sgn(r * 100, d) + '%' : '--');
const cls = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : 'dim');
const days = (from, to) => Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / DAY);
const taipeiToday = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);

// 持有滿一年才年化；不滿一年只給期間報酬
function annualize(ret, since, today) {
  if (!Number.isFinite(ret) || !since) return { held: null, annual: null };
  const held = days(since, today);
  if (held < 365 || 1 + ret <= 0) return { held, annual: null };
  return { held, annual: (1 + ret) ** (365 / held) - 1 };
}

// holdings：/api/portfolio 的 holdings；items：/api/dividends 的 items
// 回傳 { rows, total }；只算成本已知、有收盤價的持股（和面板上的總損益同一批）
export function combineReturns(holdings = [], items = [], today = taipeiToday()) {
  const byId = new Map(items.map((x) => [x.id, x]));
  const rows = [];
  for (const h of holdings) {
    if (!Number.isFinite(h.pnl) || !(h.costBasis > 0)) continue;
    const x = byId.get(h.id) ?? null;
    const estimable = x && (x.status === 'ok' || x.status === 'partial');
    const dividend = estimable ? x.net : null;
    const total = h.pnl + (dividend ?? 0);
    const ret = total / h.costBasis;
    const { held, annual } = annualize(ret, x?.avgDate ?? null, today);
    rows.push({ id: h.id, name: h.name, pnl: h.pnl, dividend, total, ret, held, annual, cost: h.costBasis, avgDate: x?.avgDate ?? null, status: x?.status ?? 'loading', note: x?.note ?? '', payments: x?.payments ?? [], pending: x?.pending ?? 0 });
  }
  const sum = (k) => rows.reduce((s, r) => s + (r[k] ?? 0), 0);
  const cost = sum('cost');
  const pnl = sum('pnl');
  const dividend = sum('dividend');
  const total = pnl + dividend;
  const ret = cost > 0 ? total / cost : null;
  // 總計的持有期間：各檔平均買進日再依成本加權；有任何一檔沒有日期就不年化
  let since = null;
  if (rows.length && rows.every((r) => r.avgDate)) {
    const t = rows.reduce((s, r) => s + r.cost * Date.parse(r.avgDate + 'T00:00:00Z'), 0) / cost;
    since = new Date(t).toISOString().slice(0, 10);
  }
  const { held, annual } = annualize(ret, since, today);
  return {
    rows,
    total: { pnl, dividend, total, ret, held, annual, cost, incomplete: rows.filter((r) => r.status !== 'ok').map((r) => r.id) },
  };
}

function injectStyle() {
  if (document.getElementById('dv-style')) return;
  const st = document.createElement('style');
  st.id = 'dv-style';
  st.textContent = `
.dv { flex: none; border: 1px solid var(--line2, #233752); border-radius: 4px; padding: 4px 8px; background: rgba(127,219,202,.05); }
.dv[open] { max-height: 46vh; overflow: auto; }
.dv summary { cursor: pointer; color: #7fdbca; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dv summary b { font-weight: 600; }
.dv-more { margin-left: 6px; color: var(--dim, #5f7590); text-decoration: underline; }
.dv-more::after { content: '點開看每檔'; } .dv[open] .dv-more::after { content: '收起'; }
.dv table { width: 100%; border-collapse: collapse; font-size: 11px; white-space: nowrap; margin-top: 4px; }
.dv th { color: var(--dim, #5f7590); font-weight: 400; font-size: 10px; text-align: right; padding: 2px 5px; border-bottom: 1px solid var(--line2, #233752); }
.dv td { text-align: right; padding: 2px 5px; border-bottom: 1px solid rgba(24,38,58,.6); }
.dv th:first-child, .dv td:first-child { text-align: left; }
.dv tbody tr { cursor: help; } .dv tbody tr:hover { background: rgba(127,219,202,.07); }
.dv tfoot td { color: #eaf3ff; border-top: 1px solid var(--line2, #233752); border-bottom: 0; }
.dv .nm { color: var(--dim, #5f7590); margin-left: 5px; font-size: 10.5px; }
.dv .na { font-size: 10px; color: var(--amber, #ffc857); border: 1px dashed rgba(255,200,87,.6); padding: 0 3px; }
.dv .pt { color: var(--amber, #ffc857); margin-left: 3px; }
.dv-foot { color: var(--dim, #5f7590); font-size: 10.5px; margin-top: 3px; white-space: normal; }
`;
  document.head.appendChild(st);
}

// 持股內容的指紋：股數、各批日期與股數、成本基準各批變了才重新查
function signature(d) {
  const hs = (d.holdings ?? []).map((h) => [h.id, h.shares, (h.lots ?? []).map((l) => [l.date, l.shares])]);
  const base = Object.values(d.sync ?? {}).map((s) => s.costBase ?? []);
  return JSON.stringify([hs, base]);
}

export function loadDividends(d, onReady) {
  const s = signature(d);
  if (s === sig || loading) return;
  sig = s;
  loading = fetch('/api/dividends', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : null))
    .then((body) => { if (body?.items) { data = body; onReady?.(); } })
    .catch(() => { sig = null; })
    .finally(() => { loading = null; });
}

function rowTip(r) {
  const head = `${r.id} ${r.name ?? ''}`.trim();
  if (r.status === 'unknown' || r.status === 'failed') return `${head}\n${r.note}`;
  const lines = r.payments.map((p) => `${p.exDate} 除息　${num(p.shares)} 股 × ${+p.perShare.toFixed(4)} 元 = ${num(p.gross)}${p.nhi ? `（扣健保補充保費 ${num(p.nhi)}）` : ''}${p.paid === false ? `　待發放${p.payDate ? ` ${p.payDate}` : ''}` : ''}`);
  const list = lines.length ? lines.join('\n') : '持有期間沒有除息';
  const held = r.held != null ? `\n平均持有 ${num(r.held)} 天（從 ${r.avgDate} 起，依買進金額加權）` : '';
  return `${head}\n${list}${r.note ? `\n※ ${r.note}` : ''}${held}`;
}

function annualCell(x) {
  if (Number.isFinite(x.annual)) return `<td class="${cls(x.annual)}">${pct(x.annual)}</td>`;
  if (x.held != null) return `<td class="dim" title="持有不滿一年，不年化">未滿一年（${num(x.held)} 天）</td>`;
  return '<td class="dim" title="有批次沒有日期，無法計算持有期間">--</td>';
}

export function dividendSection(d) {
  if (!data?.items || !d?.holdings?.length) return '';
  injectStyle();
  if (!toggleBound) {
    toggleBound = true;
    document.addEventListener('toggle', (e) => { if (e.target?.matches?.('details[data-dv]')) open = e.target.open; }, true);
  }
  const { rows, total } = combineReturns(d.holdings, data.items, data.asOf ?? taipeiToday());
  if (!rows.length) return '';
  const divCell = (r) => {
    if (r.status === 'unknown' || r.status === 'failed') return `<span class="na">${r.status === 'failed' ? '抓不到資料' : '股利無法估算'}</span>`;
    return `${sgn(r.dividend)}${r.status === 'partial' ? '<span class="pt" title="部分股數無法估算">*</span>' : ''}`;
  };
  const body = rows.map((r) => `<tr title="${esc(rowTip(r))}">
      <td><b>${esc(r.id)}</b>${r.name && r.name !== r.id ? `<span class="nm">${esc(r.name)}</span>` : ''}</td>
      <td class="${cls(r.pnl)}">${sgn(r.pnl)}</td>
      <td>${divCell(r)}</td>
      <td class="${cls(r.total)}">${sgn(r.total)}</td>
      <td class="${cls(r.ret)}">${pct(r.ret)}</td>
      ${annualCell(r)}
    </tr>`).join('');
  const nhi = data.nhi ?? { rate: 0.0211, threshold: 20000 };
  const inc = total.incomplete.length ? `；${esc(total.incomplete.join('、'))} 的股利沒有全部估到（標 * 或「無法估算」），總計只含估得到的部分` : '';
  const failed = data.failed?.length ? `；${esc(data.failed.join('、'))} 的股利資料暫時抓不到` : '';
  const pending = rows.reduce((s, r) => s + r.pending, 0);
  const brief = `已領股利 <b class="${cls(total.dividend)}">${sgn(total.dividend)}</b>　含息總報酬 <b class="${cls(total.total)}">${sgn(total.total)}</b>（${pct(total.ret)}${Number.isFinite(total.annual) ? `，年化 ${pct(total.annual)}` : ''}）`;
  return `<details class="dv" data-dv ${open ? 'open' : ''}>
    <summary>💰 股利與真實報酬（估算）：${brief}<span class="dv-more"></span></summary>
    <table>
      <thead><tr><th>代號 名稱</th><th>價差損益</th><th>已領股利</th><th>含息總報酬</th><th>報酬率</th><th>年化報酬</th></tr></thead>
      <tbody>${body}</tbody>
      <tfoot><tr><td>合計 ${rows.length} 檔</td><td class="${cls(total.pnl)}">${sgn(total.pnl)}</td><td>${sgn(total.dividend)}</td><td class="${cls(total.total)}">${sgn(total.total)}</td><td class="${cls(total.ret)}">${pct(total.ret)}</td>${annualCell(total)}</tr></tfoot>
    </table>
    <div class="dv-foot">這是估算：每次除息用「除息交易日前一天收盤後」的持股（依各批日期與股數、加上之後的成交）× 每股現金股利，單次 ≥ ${num(nhi.threshold)} 元扣二代健保補充保費 ${+(nhi.rate * 100).toFixed(2)}%，未扣匯費與股利所得稅；沒有日期的批次無法判斷除息時是否持有。配股、現增的股數以你填的各批為準。價差損益同上表（全部賣出後的淨損益）；報酬率 ＝ 含息總報酬 ÷ 總成本；持有滿一年才年化（依買進金額加權的平均持有期間）。滑鼠移到每一列可以看每次領息的日期、股數與金額${pending ? `；其中 ${num(pending)} 元已除息、還沒發放` : ''}${inc}${failed}。股利資料來自 FinMind 股利政策，以實際入帳為準。</div>
  </details>`;
}
