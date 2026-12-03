// 持股除權事件提醒（現增、配股、減資）：給 public/portfolio.js 用的小模組
//   loadCorpActions(d, onReady)：持股內容變了才向本機 /api/corp-actions 要一次，拿到後呼叫 onReady() 讓面板重畫
//   corpBanner(d)  ：表格上方的提醒區塊（股數對不上的那幾檔用醒目的樣式）
//   corpBadge(id)  ：持股列上的小標籤
//   corpHint(id)   ：成本編輯區那一檔的說明
// 只在本機 node server.mjs 有效；靜態版沒有持股面板，也不會載入這個檔案的資料。

let data = null;
let sig = null;
let loading = null;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const byId = (id) => data?.items?.find((x) => x.id === id) ?? null;

function injectStyle() {
  if (document.getElementById('ca-style')) return;
  const st = document.createElement('style');
  st.id = 'ca-style';
  st.textContent = `
.ca { flex: none; display: flex; flex-direction: column; gap: 4px; border: 1px solid var(--line2, #233752); border-radius: 4px; padding: 4px 8px; background: rgba(91,140,255,.06); }
.ca.warn { border-color: rgba(255,200,87,.45); background: rgba(255,200,87,.08); }
.ca[open] { max-height: 42vh; overflow: auto; }
.ca summary { cursor: pointer; color: #9fb9ff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ca.warn summary { color: #ffc857; }
.ca[open] summary { white-space: normal; }
.ca-more { margin-left: 6px; color: var(--dim, #5f7590); text-decoration: underline; }
.ca-more::after { content: '點開看怎麼補成本'; } .ca[open] .ca-more::after { content: '收起'; }
.ca-item { border: 1px solid var(--line2, #233752); border-left: 3px solid #5b8cff; border-radius: 4px; padding: 5px 8px; background: rgba(91,140,255,.06); }
.ca-item.warn { border-left-color: #ffc857; background: rgba(255,200,87,.09); border-color: rgba(255,200,87,.45); }
.ca-item b { color: var(--text-hi, #eaf3ff); }
.ca-item ul { margin: 3px 0 0; padding-left: 16px; }
.ca-item li { margin: 1px 0; }
.ca-item small { display: block; color: var(--dim, #5f7590); }
.ca-item .ca-hint { color: #ffc857; }
.ca-foot { color: var(--dim, #5f7590); font-size: 10.5px; }
.ca-tag { display: inline-block; margin-left: 4px; padding: 0 4px; border-radius: 3px; font-size: 10px; background: rgba(91,140,255,.18); color: #9fb9ff; cursor: help; }
.ca-tag.warn { background: rgba(255,200,87,.2); color: #ffc857; }
.ca-edit { margin: 2px 0 0; color: #ffc857; font-size: 11px; }
`;
  document.head.appendChild(st);
}

// 持股內容的指紋：股數、成本狀態、各批日期變了才重新查
function signature(d) {
  const hs = (d.holdings ?? []).map((h) => [h.id, h.shares, h.costStatus, (h.lots ?? []).map((l) => l.date)]);
  const base = Object.values(d.sync ?? {}).map((s) => s.costBase ?? []);
  return JSON.stringify([hs, base]);
}

export function loadCorpActions(d, onReady) {
  const s = signature(d);
  if (s === sig || loading) return;
  sig = s;
  loading = fetch('/api/corp-actions', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : null))
    .then((body) => { if (body?.items) { data = body; onReady?.(); } })
    .catch(() => { sig = null; })
    .finally(() => { loading = null; });
}

function eventLine(e) {
  const extra = e.estimate ? `：${esc(e.estimate)}` : '';
  return `<li>${esc(e.text)}${extra}<small class="ca-hint">→ ${esc(e.hint)}</small></li>`;
}

// 表格上方只佔一行：點開才列出各檔的說明（開合狀態記在這裡，面板重畫後維持）
let open = false;
let toggleBound = false;
export function corpBanner(d) {
  if (!data?.items?.length) return '';
  injectStyle();
  if (!toggleBound) {
    toggleBound = true;
    document.addEventListener('toggle', (e) => { if (e.target?.matches?.('details[data-ca]')) open = e.target.open; }, true);
  }
  const nameOf = (x) => {
    const nm = x.name ?? d?.holdings?.find((h) => h.id === x.id)?.name ?? null;
    return nm && nm !== x.id ? ` ${nm}` : '';
  };
  const warn = data.items.some((x) => x.level === 'warn');
  const brief = data.items.map((x) => {
    const types = [...new Set(x.events.map((e) => e.label))].join('、');
    const diff = x.mismatch?.diffs?.[0]?.diff;
    return `${x.id}${nameOf(x)} ${types}${diff ? `（股數${diff > 0 ? '多' : '少'} ${Math.abs(diff).toLocaleString('zh-TW')} 股）` : ''}`;
  }).join('、');
  const items = data.items.map((x) => {
    const title = `${x.level === 'warn' ? '⚠' : 'ⓘ'} ${x.id}${nameOf(x)}：${x.summary}`;
    return `<div class="ca-item ${x.level === 'warn' ? 'warn' : ''}"><b>${esc(title)}</b><ul>${x.events.map(eventLine).join('')}</ul></div>`;
  }).join('');
  const failed = data.failed?.length ? `；${esc(data.failed.join('、'))} 的除權資料暫時抓不到` : '';
  return `<details class="ca ${warn ? 'warn' : ''}" data-ca ${open ? 'open' : ''}>
    <summary>${warn ? '⚠' : 'ⓘ'} 持有期間的除權事件：${esc(brief)} <span class="ca-more"></span></summary>
    ${items}<div class="ca-foot">除權事件來自 FinMind 股利政策、除權息結果與減資資料，持有期間從各批最早的日期算起（沒填日期就看最近一年）。僅供參考，以公司公告與集保存摺為準${failed}</div>
  </details>`;
}

export function corpBadge(id) {
  const x = byId(id);
  if (!x) return '';
  const types = [...new Set(x.events.map((e) => e.label))].join('、') || '股數對不上';
  const tip = [x.summary, ...x.events.map((e) => e.text)].join('\n');
  return `<span class="ca-tag ${x.level === 'warn' ? 'warn' : ''}" title="${esc(tip)}">${esc(types)}</span>`;
}

export function corpHint(id) {
  const x = byId(id);
  if (!x) return '';
  injectStyle();
  const ev = x.events.find((e) => !e.upcoming);
  return `<div class="ca-edit">⚠ ${esc(x.summary)}${ev ? `。${esc(ev.text)}，${esc(ev.hint)}` : ''}</div>`;
}
