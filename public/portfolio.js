// 我的持股面板（ES module）
//   mount(containerEl, { snap, showStock }) → Promise<boolean>
//     false：沒有持股檔、靜態版（GitHub Pages）或讀取失敗，由呼叫端把分頁藏起來
//     true ：已畫好面板（portfolio.json 格式錯誤時也回 true，面板上會列出要修正的地方）
//   update(snap)：快照更新時呼叫，重新向本機伺服器要一次最新的損益
//
// 持股資料只從本機 node server.mjs 的 /api/portfolio 讀取；靜態版不會有這支 API。

const STATIC = document.querySelector('meta[name="tw-deck-mode"]')?.content === 'static';
const PALETTE = ['#3ee8ff', '#a68bff', '#ffc857', '#5b8cff', '#ff9ad5', '#7fdbca', '#c9b6ff', '#ffb27a'];
const SIGNAL_LABELS = { aboveMa20: '站上月線', maBull: '多頭排列', volSurge: '量增', breakout20: '突破20日高', foreignBuy3: '外資連買', trustBuy3: '投信連買' };

let root = null;
let ctx = null;
let busy = null;
let last = null;
let selected = null;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const num = (v, d = 0) => (Number.isFinite(v) ? v.toLocaleString('zh-TW', { minimumFractionDigits: d, maximumFractionDigits: d }) : '--');
const sgn = (v, d = 0) => (Number.isFinite(v) ? (v > 0 ? '+' : '') + num(v, d) : '--');
const cls = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : 'dim');
const pct = (r, d = 2) => (Number.isFinite(r) ? sgn(r * 100, d) + '%' : '--');
const price = (v) => (Number.isFinite(v) ? num(v, v >= 1000 ? 0 : v >= 100 ? 1 : 2) : '--');
function lotsText(shares) {
  const z = Math.floor(shares / 1000), o = shares % 1000;
  return [z ? `${num(z)} 張` : '', o ? `${num(o)} 股` : ''].filter(Boolean).join(' ') || '0 股';
}
// 大金額縮成「萬／億」，小於 10 萬直接顯示
function money(v, signed = false) {
  if (!Number.isFinite(v)) return '--';
  const a = Math.abs(v), s = signed && v > 0 ? '+' : v < 0 ? '-' : '';
  if (a >= 1e8) return `${s}${num(a / 1e8, 2)} 億`;
  if (a >= 1e5) return `${s}${num(a / 1e4, 1)} 萬`;
  return `${s}${num(a)}`;
}

// 時間顯示：今天只顯示時分，其他天加上月日（台灣時間）
const TPE = { timeZone: 'Asia/Taipei' };
function when(iso) {
  if (!iso) return '--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--';
  const day = (x) => x.toLocaleDateString('en-CA', TPE);
  const hm = d.toLocaleTimeString('en-GB', { ...TPE, hour: '2-digit', minute: '2-digit' });
  if (day(d) === day(new Date())) return hm;
  const md = d.toLocaleDateString('en-US', { ...TPE, month: '2-digit', day: '2-digit' });
  return `${md} ${hm}`;
}
const KIND_TEXT = { network: '網路', auth: '登入', config: '設定', permission: '權限', internal: '程式內部' };
const DISABLED_TITLE = { config: '連線設定錯誤', auth: '登入被拒', permission: 'API 權限無法使用', network: '網路錯誤', internal: '來源程式錯誤' };
const REF_NOTE = '僅供參考，以證交所和櫃買中心的資料為準';

function injectStyle() {
  if (document.getElementById('pf-style')) return;
  const st = document.createElement('style');
  st.id = 'pf-style';
  st.textContent = `
.pf { --pf-line: var(--line, #18263a); --pf-line2: var(--line2, #233752); height: 100%; min-height: 0; display: flex; flex-direction: column; gap: 6px; color: var(--text, #c9d6e8); font: 12px/1.35 var(--mono, Menlo, monospace); }
.pf .up { color: var(--up, #ff4d5e); } .pf .down { color: var(--down, #20d68a); } .pf .dim { color: var(--dim, #5f7590); }
.pf-sum { flex: none; display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)) auto; gap: 6px; }
.pf-stat { padding: 3px 8px; border: 1px solid var(--pf-line); border-left: 2px solid var(--cyan, #3ee8ff); background: linear-gradient(90deg, rgba(62,232,255,.06), transparent 70%); min-width: 0; }
.pf-stat label { display: block; color: var(--dim); font-size: 10px; letter-spacing: 1px; white-space: nowrap; }
.pf-stat b { display: block; font-size: 17px; font-weight: 600; color: #eaf3ff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pf-stat b.up { color: var(--up); text-shadow: 0 0 10px rgba(255,77,94,.35); } .pf-stat b.down { color: var(--down); text-shadow: 0 0 10px rgba(32,214,138,.3); }
.pf-stat i { font-style: normal; font-size: 10.5px; color: var(--dim); white-space: nowrap; }
.pf-btn { align-self: stretch; font: 400 10px var(--mono, monospace); color: var(--dim); background: transparent; border: 1px solid var(--pf-line2); padding: 0 8px; cursor: pointer; }
.pf-btn:hover { color: var(--cyan); border-color: var(--cyan); }
.pf-body { flex: 1; min-height: 0; display: grid; grid-template-columns: minmax(0, 1fr) 220px; gap: 8px; }
.pf-table { min-height: 0; overflow: auto; border-top: 1px solid var(--pf-line); scrollbar-width: thin; scrollbar-color: var(--pf-line2) transparent; }
.pf-table table { width: 100%; border-collapse: collapse; font-size: 11px; white-space: nowrap; }
.pf-table th { position: sticky; top: 0; z-index: 1; background: rgba(6,10,18,.96); color: var(--dim); font-weight: 400; font-size: 10px; text-align: right; padding: 3px 5px; border-bottom: 1px solid var(--pf-line2); }
.pf-table th:first-child, .pf-table td:first-child { text-align: left; }
.pf-table td { text-align: right; padding: 0 5px; height: 26px; border-bottom: 1px solid rgba(24,38,58,.6); }
.pf-table tbody tr { cursor: pointer; animation: pfIn .45s both; }
.pf-table tbody tr:hover, .pf-table tbody tr.on { background: rgba(62,232,255,.07); }
.pf-table tbody tr.on td:first-child { box-shadow: inset 2px 0 0 var(--cyan); }
.pf-table td b { color: #eaf3ff; font-weight: 500; } .pf-table td .nm { color: var(--dim); margin-left: 5px; font-size: 10.5px; }
.pf-table td .sw { display: inline-block; width: 6px; height: 6px; margin-right: 5px; vertical-align: 1px; }
.pf-table td .etf { margin-left: 4px; font-size: 9px; color: var(--amber, #ffc857); border: 1px solid rgba(255,200,87,.5); padding: 0 2px; }
.pf-table td.pf-big { color: #eaf3ff; }
.pf-table tfoot td { position: sticky; bottom: 0; background: rgba(6,10,18,.96); border-top: 1px solid var(--pf-line2); border-bottom: 0; color: #eaf3ff; }
.pf-score { display: inline-flex; gap: 2px; vertical-align: -1px; }
.pf-score i { width: 4px; height: 10px; background: var(--pf-line2); }
.pf-score i.on { background: var(--violet, #a68bff); box-shadow: 0 0 5px var(--violet, #a68bff); }
.pf-side { min-height: 0; display: flex; flex-direction: column; gap: 6px; overflow: hidden; }
.pf-h { color: #dbe7f7; font: 600 10.5px var(--sans, sans-serif); letter-spacing: 1px; display: flex; gap: 6px; align-items: center; }
.pf-h::before { content: ""; width: 2px; height: 9px; background: var(--cyan); box-shadow: 0 0 6px var(--cyan); }
.pf-donut { position: relative; flex: none; display: flex; gap: 8px; align-items: center; }
.pf-donut svg { flex: none; width: 104px; height: 104px; overflow: visible; }
.pf-donut path { transition: opacity .2s, transform .2s; transform-origin: 52px 52px; cursor: pointer; }
.pf-donut path:hover, .pf-donut path.on { transform: scale(1.05); filter: drop-shadow(0 0 4px currentColor); }
.pf-leg { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; font-size: 10.5px; }
.pf-leg div { display: grid; grid-template-columns: 8px 1fr auto; gap: 5px; align-items: center; cursor: pointer; }
.pf-leg div:hover span { color: #eaf3ff; }
.pf-leg i { width: 7px; height: 7px; } .pf-leg span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pf-ind { flex: 1; min-height: 0; overflow: auto; display: flex; flex-direction: column; gap: 3px; scrollbar-width: thin; scrollbar-color: var(--pf-line2) transparent; }
.pf-ind .r { display: grid; grid-template-columns: 1fr auto; font-size: 10.5px; }
.pf-ind .bar { grid-column: 1 / 3; height: 4px; background: var(--pf-line); }
.pf-ind .bar span { display: block; height: 100%; background: linear-gradient(90deg, var(--violet, #a68bff), var(--cyan, #3ee8ff)); box-shadow: 0 0 6px rgba(62,232,255,.4); transition: width .8s; }
.pf-foot { flex: none; display: flex; gap: 14px; flex-wrap: wrap; font-size: 10px; color: var(--dim); border-top: 1px solid var(--pf-line); padding-top: 3px; }
.pf-foot .lock { color: var(--cyan); }
.pf-err { margin: auto; max-width: 560px; padding: 14px 18px; border: 1px solid rgba(255,77,94,.55); background: rgba(255,77,94,.05); }
.pf-err h4 { color: var(--up); font: 600 13px var(--sans, sans-serif); margin-bottom: 6px; }
.pf-err ul { margin: 6px 0 8px 18px; color: #eaf3ff; font-size: 11.5px; line-height: 1.6; }
.pf-err p { color: var(--dim); font-size: 11px; }
.pf-sync { flex: none; display: flex; flex-direction: column; gap: 4px; }
.pf-sync-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 11px; }
.pf-sync-row .src { display: inline-flex; align-items: center; gap: 6px; color: #dbe7f7; }
.pf-sync-row .pf-ref { margin-left: auto; }
.pf-dot { width: 7px; height: 7px; border-radius: 50%; display: inline-block; flex: none; }
.pf-dot.g { background: var(--down, #20d68a); box-shadow: 0 0 6px var(--down, #20d68a); }
.pf-dot.y { background: var(--amber, #ffc857); box-shadow: 0 0 6px var(--amber, #ffc857); }
.pf-dot.r { background: var(--up, #ff4d5e); box-shadow: 0 0 6px var(--up, #ff4d5e); }
.pf-dot.n { background: var(--dim, #5f7590); }
.pf-ref { color: var(--dim); font-size: 10px; }
.pf-box { padding: 4px 9px; border: 1px solid; font-size: 11px; line-height: 1.5; }
.pf-box b { font-weight: 600; } .pf-box small { display: block; color: var(--dim); font-size: 10.5px; }
.pf-box.y { border-color: rgba(255,200,87,.55); background: rgba(255,200,87,.06); } .pf-box.y b { color: var(--amber, #ffc857); }
.pf-box.r { border-color: rgba(255,77,94,.6); background: rgba(255,77,94,.06); } .pf-box.r b { color: var(--up, #ff4d5e); }
.pf-box.n { border-color: var(--pf-line2); background: rgba(95,117,144,.08); } .pf-box.n b { color: #b9c7da; }
.pf-box ul { margin: 2px 0 0 16px; color: #dbe7f7; }
.pf-note { font-size: 10.5px; color: var(--amber, #ffc857); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pf-note.dim { color: var(--dim); }
.pf-sync-btn { font: 400 10px var(--mono, monospace); color: var(--cyan, #3ee8ff); background: transparent; border: 1px solid rgba(62,232,255,.45); padding: 1px 8px; cursor: pointer; }
.pf-sync-btn:hover:not(:disabled) { background: rgba(62,232,255,.1); }
.pf-sync-btn:disabled { color: var(--dim); border-color: var(--pf-line2); cursor: default; }
.pf-table td .tg { margin-left: 4px; font-size: 9px; color: #9fb3cc; border: 1px solid var(--pf-line2); padding: 0 3px; }
.pf-table td .tbd { font-size: 10px; color: var(--amber, #ffc857); border: 1px dashed rgba(255,200,87,.6); padding: 0 3px; }
@keyframes pfIn { from { opacity: 0; transform: translateX(8px); } }
@media (max-width: 760px) { .pf-sum { grid-template-columns: repeat(2, minmax(0, 1fr)); } .pf-body { grid-template-columns: 1fr; } .pf-side { max-height: 260px; } }
`;
  document.head.append(st);
}

async function fetchPortfolio() {
  const r = await fetch('/api/portfolio', { cache: 'no-store' });
  let body = null;
  try { body = await r.json(); } catch {}
  return { status: r.status, ok: r.ok, body };
}

function arc(cx, cy, r0, r1, a0, a1) {
  // a0、a1 為弧度，從 12 點鐘方向順時針
  const p = (r, a) => [cx + r * Math.sin(a), cy - r * Math.cos(a)];
  if (a1 - a0 >= Math.PI * 2 - 1e-6) a1 = a0 + Math.PI * 2 - 1e-4;
  const large = a1 - a0 > Math.PI ? 1 : 0;
  const [x0, y0] = p(r1, a0), [x1, y1] = p(r1, a1), [x2, y2] = p(r0, a1), [x3, y3] = p(r0, a0);
  return `M${x0},${y0}A${r1},${r1} 0 ${large} 1 ${x1},${y1}L${x2},${y2}A${r0},${r0} 0 ${large} 0 ${x3},${y3}Z`;
}

function renderError(body, status) {
  const details = body?.details ?? [];
  root.innerHTML = `<div class="pf"><div class="pf-err">
    <h4>⚠ 持股檔讀取失敗${status ? `（HTTP ${status}）` : ''}</h4>
    <div>${esc(body?.error ?? '未知錯誤')}</div>
    ${details.length ? `<ul>${details.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>` : ''}
    <p>修改專案根目錄的 portfolio.json 後，按「重新讀取」或重新整理頁面。持股資料只存在這台電腦，不會上傳。</p>
    <button class="pf-btn" data-pf="reload" style="margin-top:8px;padding:2px 10px">重新讀取</button>
  </div></div>`;
}

// 按下「立即同步」後在畫面上倒數用：id → { until（冷卻結束的時間） }
const cooldowns = new Map();
let pollTimer = null;
let tickTimer = null;
let autoTimer = null;

function syncButton(id, s) {
  if (!s.trigger) return '';
  const left = Math.max(s.trigger.cooldownLeftSec ?? 0, Math.ceil(((cooldowns.get(id)?.until ?? 0) - Date.now()) / 1000));
  if (s.trigger.syncing) return `<button class="pf-sync-btn" disabled>同步中…</button>`;
  if (left > 0) return `<button class="pf-sync-btn" data-pf-sync="${esc(id)}" data-pf-cd="${Date.now() + left * 1000}" disabled>立即同步（${left} 秒）</button>`;
  return `<button class="pf-sync-btn" data-pf-sync="${esc(id)}" title="請來源程式現在再同步一次">⟳ 立即同步</button>`;
}

function syncResult(s) {
  const r = s.trigger?.result;
  if (!r || s.trigger.syncing) return '';
  if (r.ok) return `<span class="pf-note dim">立即同步完成（${esc(when(r.at))}）</span>`;
  return `<span class="pf-note">立即同步沒有完成：${esc(r.message)}</span>`;
}

function syncRow(id, s, ref = '') {
  const L = esc(s.label);
  const last = when(s.lastSuccessAt);
  const err = s.error ?? {};
  const code = err.code ? `（${esc(err.code)}）` : '';
  const msg = err.message ? `<small>${esc(err.message)}</small>` : '';
  const tail = `${syncButton(id, s)}${syncResult(s)}`;
  const pe = s.pullError;
  switch (s.health) {
    case 'ok':
      return `<div class="pf-sync-row"><span class="src"><span class="pf-dot g"></span>${L}同步 ${esc(last)}</span>${tail}${ref}</div>`;
    case 'stale':
      return `<div class="pf-sync-row"><span class="src" title="最後一次嘗試：${esc(when(s.attemptAt))}"><span class="pf-dot y"></span>${L}資料是 ${esc(last)} 的</span>${tail}${ref}</div>`;
    case 'never':
      return `<div class="pf-sync-row"><span class="src"><span class="pf-dot n"></span><span class="dim">尚未取得${L}持股，目前只顯示手動持股</span></span>${tail}${s.status === 'error' && err.message ? `<span class="pf-note dim">來源程式回報：${esc(err.message)}，會自動重試</span>` : ''}${ref}</div>`;
    case 'retrying':
      return `<div class="pf-box y"><b>${L}同步暫時失敗（${esc(KIND_TEXT[err.kind] ?? '未知原因')}）${code}</b>，會自動重試，最後成功 ${esc(last)} ${tail}${msg}</div>`;
    case 'disabled':
      return `<div class="pf-box r"><b>${L}同步失敗：${esc(DISABLED_TITLE[err.kind] ?? '已停用')}${code}</b> ${tail}${msg}<small>來源程式已停止重試，處理完後請依來源程式的方式解除停用。${s.hasData ? `下面顯示的是 ${esc(last)} 的資料。` : ''}</small></div>`;
    case 'blocked':
      return `<div class="pf-box r"><b>${L}同步程式已停止${code}</b> ${tail}${msg}<small>這通常是來源程式被修改或和券商元件不相容，不會自動重試。${s.hasData ? `下面顯示的是 ${esc(last)} 的資料。` : ''}</small></div>`;
    case 'unreachable':
      return `<div class="pf-box n" title="${esc(pe?.message ?? '')}"><b>無法連到${L}的來源</b>，${s.hasData ? `顯示的是上次取得的資料（${esc(last)}）` : `尚未取得${L}持股`} ${tail}<small>最後一次嘗試 ${esc(when(pe?.at))}；連線恢復後會自動更新。</small></div>`;
    case 'invalid':
      return `<div class="pf-box r"><b>${L}的資料格式不對，這次的資料沒有採用</b> ${tail}<small>${esc(pe?.message ?? '')}</small>${pe?.details?.length ? `<ul>${pe.details.slice(0, 5).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}${s.hasData ? `<small>顯示的是上次取得的資料（${esc(last)}）。</small>` : ''}</div>`;
    default:
      return '';
  }
}

function renderSync(d) {
  if (!d.sync) return '';
  const n = d.notices ?? {};
  const REF = `<span class="pf-ref">ⓘ ${REF_NOTE}</span>`;
  let refUsed = false;
  const rows = Object.entries(d.sync).map(([id, s]) => {
    const inline = !refUsed && ['ok', 'stale', 'never'].includes(s.health);
    if (inline) refUsed = true;
    return syncRow(id, s, inline ? REF : '');
  }).join('');
  const out = [];
  const note = (text, cls = '', title = '') => `<div class="pf-note ${cls}" title="${esc(title ? `${text}\n${title}` : text)}">${esc(text)}</div>`;
  if (n.configErrors?.length) out.push(`<div class="pf-box r"><b>broker-sources.json 有 ${n.configErrors.length} 個地方要修正</b>（有問題的來源已略過）<ul>${n.configErrors.slice(0, 6).map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>`);
  for (const w of n.warnings ?? []) out.push(note(`⚠ ${w.label}：${w.message || w.kind}${w.id ? `（${w.id}）` : ''}，未計入`));
  for (const x of n.duplicates ?? []) out.push(note(`⚠ 這幾檔${x.label}已經有了：${x.ids.join('、')}。portfolio.json 只放其他券商的持股，確認後請刪除或搬到成本基準檔（目前兩邊合併計算）`));
  for (const x of n.soldOut ?? []) out.push(note(`成本基準檔裡的 ${x.ids.join('、')} 在${x.label}庫存裡沒有，視為已賣光、未計入，可以刪除那幾筆`, 'dim', x.file));
  for (const x of n.costErrors ?? []) out.push(`<div class="pf-box r" title="${esc([x.file, ...x.details].join('\n'))}"><b>${esc(x.label)}的成本基準檔格式有誤</b>，這個來源的持股成本先標「待確認」<small>${esc(x.details?.[0] ?? x.message)}</small></div>`);
  const unk = d.totals?.unknownCost ?? [];
  if (unk.length) {
    const files = Object.values(d.sync).map((s) => s.costFile).filter(Boolean).join('、');
    out.push(note(`成本待確認：${unk.join('、')}（只算市值，不算進總成本與損益）。請到成本基準檔補上或修正起始成本`, '', `成本基準檔：${files}`));
  }
  return `<div class="pf-sync">${rows}${refUsed ? '' : `<div class="pf-ref">ⓘ ${REF_NOTE}</div>`}${out.join('')}</div>`;
}

function tagsOf(h, d) {
  if (!d.sync) return '';
  return (h.sources ?? []).map((src) => `<span class="tg">${esc(src === 'manual' ? '手動' : d.sync[src]?.label ?? '同步')}</span>`).join('');
}

function render(d) {
  const t = d.totals;
  const colorOf = new Map();
  d.holdings.forEach((h, i) => colorOf.set(h.id, i < PALETTE.length - 1 ? PALETTE[i] : '#50627a'));

  // 環圈圖：前 7 檔 + 其他
  const priced = d.holdings.filter((h) => h.marketValue != null && h.marketValue > 0);
  const top = priced.slice(0, PALETTE.length - 1);
  const rest = priced.slice(PALETTE.length - 1);
  const slices = top.map((h) => ({ id: h.id, name: h.name, w: h.weight, color: colorOf.get(h.id) }));
  if (rest.length) slices.push({ id: null, name: `其他 ${rest.length} 檔`, w: rest.reduce((s, h) => s + h.weight, 0), color: '#50627a' });
  let a = 0;
  const paths = slices.map((s) => {
    const a0 = a, a1 = a + s.w * Math.PI * 2; a = a1;
    return `<path d="${arc(52, 52, 33, 50, a0 + 0.012, Math.max(a0 + 0.013, a1 - 0.012))}" fill="${s.color}" style="color:${s.color}" ${s.id ? `data-pf-id="${esc(s.id)}" data-pf-name="${esc(s.name)}"` : ''}><title>${esc(s.name)} ${num(s.w * 100, 1)}%</title></path>`;
  }).join('');

  const rows = d.holdings.map((h, i) => {
    const lotTip = h.lots.map((l) => `${l.date ?? '日期未填'}　${lotsText(l.shares)} @ ${Number.isFinite(l.cost) ? price(l.cost) : '成本待確認'}${l.note ? `　${l.note}` : ''}`).join('\n');
    const tip = `${h.id} ${h.name}\n${lotTip}\n\n買進成本（含手續費）${h.costStatus === 'unknown' ? '待確認' : num(h.costBasis)}\n賣出手續費 ${num(h.sellFee)}、證交稅 ${num(h.sellTax)}（${+(h.taxRate * 100).toFixed(4)}%）\n賣出後淨得 ${num(h.netValue)}${h.priceSource === 'history' ? `\n※ 收盤價取自個股日線（${h.priceDate}）` : ''}`;
    const sc = h.signal?.score;
    const chk = h.signal ? Object.entries(h.signal.checks).filter(([, v]) => v).map(([k]) => SIGNAL_LABELS[k]).join('、') || '無' : '';
    return `<tr data-pf-id="${esc(h.id)}" data-pf-name="${esc(h.name)}" title="${esc(tip)}" class="${selected === h.id ? 'on' : ''}" style="animation-delay:${i * 35}ms">
      <td><span class="sw" style="background:${colorOf.get(h.id)}"></span><b>${esc(h.id)}</b>${h.name !== h.id ? `<span class="nm">${esc(h.name)}</span>` : ''}${h.etf ? '<span class="etf">ETF</span>' : ''}${tagsOf(h, d)}</td>
      <td>${lotsText(h.shares)}</td>
      <td>${h.costStatus === 'unknown' ? '<span class="tbd" title="成本待確認：只算市值，不算進損益">待確認</span>' : price(h.avgCost)}</td>
      <td class="pf-big">${price(h.close)}</td>
      <td class="pf-big">${num(h.marketValue)}</td>
      <td class="${cls(h.pnl)}">${sgn(h.pnl)}</td>
      <td class="${cls(h.ret)}">${pct(h.ret)}</td>
      <td class="${cls(h.dayPct)}">${sgn(h.dayPct, 2)}%<br><span style="font-size:10px">${sgn(h.dayPnl)}</span></td>
      <td title="${esc(h.signal ? `訊號 ${sc}/6：${chk}` : '訊號資料抓不到')}">${h.signal ? `<span class="pf-score">${Array.from({ length: 6 }, (_, k) => `<i class="${k < sc ? 'on' : ''}"></i>`).join('')}</span> ${sc}` : '<span class="dim">--</span>'}</td>
    </tr>`;
  }).join('');

  const ind = d.industries.map((x) => `<div class="r"><span>${esc(x.name)}</span><span class="dim">${num(x.weight * 100, 1)}%</span><div class="bar"><span style="width:${(x.weight * 100).toFixed(2)}%"></span></div></div>`).join('');
  const rate = (r) => +(r * 100).toFixed(4) + '%';
  const feeNote = `損益為「現在全部賣出後的淨損益」：已扣買進與賣出手續費 ${rate(d.fees.fee)}、證交稅 ${rate(d.fees.tax)}（ETF ${rate(d.fees.etfTax)}），未計券商折扣與最低手續費`;

  root.innerHTML = `<div class="pf">
    ${renderSync(d)}
    <div class="pf-sum">
      <div class="pf-stat"><label>總市值</label><b>${money(t.marketValue)}</b><i>${t.count} 檔 · ${t.lots} 筆</i></div>
      <div class="pf-stat"><label>總成本（含手續費）</label><b>${money(t.costBasis)}</b><i>${t.unknownCost?.length ? `另 ${t.unknownCost.length} 檔成本待確認` : `買進金額 ${money(t.buyAmount)}`}</i></div>
      <div class="pf-stat"><label>未實現損益（賣出淨額）</label><b class="${cls(t.pnl)}">${money(t.pnl, true)}</b><i>淨得 ${money(t.netValue)}</i></div>
      <div class="pf-stat"><label>報酬率</label><b class="${cls(t.ret)}">${pct(t.ret)}</b><i>扣除交易成本後</i></div>
      <div class="pf-stat"><label>今日損益</label><b class="${cls(t.dayPnl)}">${money(t.dayPnl, true)}</b><i class="${cls(t.dayPct)}">${Number.isFinite(t.dayPct) ? sgn(t.dayPct, 2) + '%' : '--'} · ${esc(d.dataDate ?? '--')}</i></div>
      <button class="pf-btn" data-pf="reload" title="${d.sync ? '重新讀取 portfolio.json 和券商同步的資料' : '重新讀取 portfolio.json'}">⟳ 重新讀取</button>
    </div>
    <div class="pf-body">
      <div class="pf-table"><table>
        <thead><tr><th>代號 名稱</th><th>股數</th><th>均價</th><th>收盤</th><th>市值</th><th>損益</th><th>報酬率</th><th>今日漲跌</th><th>訊號</th></tr></thead>
        <tbody>${rows}</tbody>
        <tfoot><tr><td>合計 ${t.count} 檔</td><td></td><td></td><td></td><td>${num(t.marketValue)}</td><td class="${cls(t.pnl)}">${sgn(t.pnl)}</td><td class="${cls(t.ret)}">${pct(t.ret)}</td><td class="${cls(t.dayPnl)}">${sgn(t.dayPnl)}</td><td></td></tr></tfoot>
      </table></div>
      <div class="pf-side">
        <div class="pf-h">持股比重 <span class="dim" style="font:400 9.5px var(--mono)">依市值</span></div>
        <div class="pf-donut">
          <svg viewBox="0 0 104 104">${paths}
            <text x="52" y="49" text-anchor="middle" fill="#5f7590" font-size="8">總市值</text>
            <text x="52" y="61" text-anchor="middle" fill="#eaf3ff" font-size="10.5" font-weight="600">${money(t.marketValue)}</text>
          </svg>
          <div class="pf-leg">${slices.map((s) => `<div ${s.id ? `data-pf-id="${esc(s.id)}" data-pf-name="${esc(s.name)}"` : ''}><i style="background:${s.color}"></i><span>${esc(s.name)}</span><span class="dim">${num(s.w * 100, 1)}%</span></div>`).join('')}</div>
        </div>
        <div class="pf-h">產業比重</div>
        <div class="pf-ind">${ind}</div>
      </div>
    </div>
    <div class="pf-foot">
      <span class="lock">${d.sync ? '🔒 持股資料只存在這台電腦（portfolio.json 與券商同步快取），不會上傳' : '🔒 持股資料只存在這台電腦的 portfolio.json，不會上傳'}</span>
      <span>${esc(feeNote)}</span>
      ${d.unpriced.length ? `<span class="up">⚠ 找不到收盤價：${esc(d.unpriced.join('、'))}（未計入總計）</span>` : ''}
    </div>
  </div>`;
  scheduleSync(d);
}

// 有券商來源時：每 60 秒重新讀一次；有來源在同步中時每 5 秒讀一次；按鈕冷卻每秒倒數
function scheduleSync(d) {
  clearTimeout(pollTimer); pollTimer = null;
  if (!d.sync) return;
  const syncing = Object.values(d.sync).some((s) => s.trigger?.syncing);
  if (syncing) pollTimer = setTimeout(refresh, 5000);
  autoTimer ??= setInterval(() => { if (root?.isConnected && root.offsetParent !== null) refresh(); }, 60_000);
  tickTimer ??= setInterval(() => {
    if (!root) return;
    for (const b of root.querySelectorAll('[data-pf-cd]')) {
      const left = Math.ceil((Number(b.dataset.pfCd) - Date.now()) / 1000);
      if (left > 0) b.textContent = `立即同步（${left} 秒）`;
      else { b.removeAttribute('data-pf-cd'); b.disabled = false; b.textContent = '⟳ 立即同步'; b.title = '請來源程式現在再同步一次'; }
    }
  }, 1000);
}

async function syncNow(id, btn) {
  btn.disabled = true;
  btn.textContent = '同步中…';
  try {
    const r = await fetch(`/api/broker-sources/${encodeURIComponent(id)}/sync`, { method: 'POST', headers: { 'X-TW-Deck': '1' } });
    const body = await r.json().catch(() => ({}));
    if (r.status === 429 && body.retryAfter) cooldowns.set(id, { until: Date.now() + body.retryAfter * 1000 });
    else if (!r.ok) btn.title = body.error ?? `HTTP ${r.status}`;
  } catch (e) {
    btn.title = e.message;
  }
  refresh();
}

function onClick(e) {
  const sb = e.target.closest('[data-pf-sync]');
  if (sb && !sb.disabled) { syncNow(sb.dataset.pfSync, sb); return; }
  const b = e.target.closest('[data-pf="reload"]');
  if (b) { refresh(); return; }
  const el = e.target.closest('[data-pf-id]');
  if (!el || !root.contains(el)) return;
  selected = el.dataset.pfId;
  root.querySelectorAll('tbody tr').forEach((r) => r.classList.toggle('on', r.dataset.pfId === selected));
  root.querySelectorAll('.pf-donut path').forEach((p) => p.classList.toggle('on', p.dataset.pfId === selected));
  ctx?.showStock?.(el.dataset.pfId, el.dataset.pfName);
}

async function refresh() {
  if (busy) return busy;
  busy = (async () => {
    try {
      const r = await fetchPortfolio();
      if (r.ok && r.body?.holdings) { last = r.body; render(r.body); return true; }
      if (r.status === 422) { renderError(r.body, r.status); return true; }
      // 檔案被刪掉、伺服器暫時失敗：已經畫過的話保留舊畫面
      if (last) return true;
      return false;
    } catch {
      return Boolean(last);
    } finally {
      busy = null;
    }
  })();
  return busy;
}

export async function mount(containerEl, context = {}) {
  if (STATIC || !containerEl) return false; // 靜態版（GitHub Pages）沒有持股資料
  root = containerEl;
  ctx = context;
  injectStyle();
  root.removeEventListener('click', onClick);
  root.addEventListener('click', onClick);
  try {
    const r = await fetchPortfolio();
    if (r.ok && r.body?.holdings) { last = r.body; render(r.body); return true; }
    if (r.status === 422) { renderError(r.body, r.status); return true; }
    if (r.body?.error) console.info('[portfolio]', r.body.error);
    root.innerHTML = '';
    return false;
  } catch (e) {
    console.info('[portfolio] 無法讀取持股：', e.message);
    root.innerHTML = '';
    return false;
  }
}

export async function update(snap) {
  if (!root) return;
  if (ctx) ctx.snap = snap;
  await refresh();
}
