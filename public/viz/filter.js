// 展示模式的產業篩選：只畫選定產業（或只畫持股＋自選股）的股票。
// 這裡只放純函式（不碰 DOM），引擎 galaxy.js 用它算出要交給各模式的股票子集合，測試也直接引用。
//
// 狀態（字串，寫在網址 &ind= 與 localStorage 的 galaxy.ind）：
//   ''（或沒有）           全部產業
//   'mine'                 只看持股＋自選股（靜態版沒有持股，只看自選股）
//   '半導體業,電子零組件業'  只看這幾個產業（逗號分隔，順序不重要）

export const MINE = 'mine';

// 網址或 localStorage 的字串 → { kind: 'all' | 'mine' | 'ind', names: Set }
export function parseFilter(s) {
  const t = String(s ?? '').trim();
  if (!t || t === 'all') return { kind: 'all', names: new Set() };
  if (t === MINE) return { kind: 'mine', names: new Set() };
  const names = new Set(t.split(',').map((x) => x.trim()).filter(Boolean));
  return names.size ? { kind: 'ind', names } : { kind: 'all', names };
}

// 反過來：狀態 → 字串（全部產業回傳空字串，代表「不要帶參數」）
export function serializeFilter(f) {
  if (!f || f.kind === 'all') return '';
  if (f.kind === 'mine') return MINE;
  return [...f.names].join(',');
}

// 只留快照裡真的有的產業；全部都對不上（例如網址打錯字）就當作全部產業。
// 刻意清空（按「清除」，names 是空的）則維持空的，畫面提示使用者去勾選。
export function validFilter(f, industries) {
  if (f.kind !== 'ind' || !f.names.size) return f;
  const have = new Set(industries.map((i) => i.name));
  const names = new Set([...f.names].filter((n) => have.has(n)));
  return names.size ? { kind: 'ind', names } : { kind: 'all', names };
}

// 依篩選取出股票子集合。stocks 是快照的陣列列（[id, name, ind, pct, value, close]），industries 是快照的產業清單。
// mineIds：持股＋自選股的代號（Set），只有 kind＝'mine' 會用到。
// 回傳 { stocks, industries, names }：names＝留下來的產業名稱（Set），全部產業時是 null。
export function applyFilter(stocks, industries, f, mineIds) {
  if (!f || f.kind === 'all') return { stocks, industries, names: null };
  const keep = f.kind === 'mine' ? (s) => mineIds?.has(String(s[0])) : (s) => f.names.has(s[2]);
  const out = stocks.filter(keep);
  const names = f.kind === 'mine' ? new Set(out.map((s) => s[2])) : new Set(f.names);
  return { stocks: out, industries: industries.filter((i) => names.has(i.name)), names };
}

// 按鈕上的短標籤（工具列很擠，越短越好；完整說明見 filterTitle）
export function filterLabel(f, canHold) {
  if (!f || f.kind === 'all') return '產業';
  if (f.kind === 'mine') return canHold ? '持股＋自選' : '自選股';
  const list = [...f.names];
  if (!list.length) return '產業：未選';
  return list.length === 1 ? shortName(list[0]) : `產業 ×${list.length}`;
}

// 按鈕的滑鼠提示：目前篩了什麼、畫面上幾檔
export function filterTitle(f, canHold, n) {
  const tail = '（點一下選產業）';
  if (!f || f.kind === 'all') return `顯示全部產業 ${n} 檔${tail}`;
  if (f.kind === 'mine') return `只看${canHold ? '持股＋自選股' : '自選股'}：${n} 檔${tail}`;
  if (!f.names.size) return `還沒選產業${tail}`;
  return `只看 ${[...f.names].join('、')}：${n} 檔${tail}`;
}

const shortName = (n) => n.replace(/(?<!產)(工業|業)$/, '');
