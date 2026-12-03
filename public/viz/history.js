// 全市場歷史衍生資料（欄位說明見 docs/history-data.md）。需要它的星系模式共用這一份，只抓一次。
// 本機版第一次會在背景補資料（status.ready 為 false），失敗或還沒補完時 30 秒後再抓一次。
const isStatic = () => document.querySelector('meta[name="tw-deck-mode"]')?.content === 'static';
let h = null, loading = false, nextAt = 0, error = null, retry = null;
const subs = new Set();
const ready = () => h && (!h.status || h.status.ready);

// 每一幀都可以呼叫：有資料就回傳，還沒有就回傳 null 並在背景抓
export function getHistory() {
  if (!ready() && !loading && performance.now() >= nextAt) {
    loading = true;
    fetch(isStatic() ? 'data/history.json' : '/api/history')
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
      .then((j) => { h = j; error = null; for (const f of subs) f(j); })
      .catch((e) => { error = e.message; })
      .finally(() => {
        loading = false; nextAt = performance.now() + 30_000;
        // 沒有人每幀呼叫（例如展示模式沒開）但有訂閱者在等：30 秒後自己再抓一次
        if (!ready() && subs.size && !retry) retry = setTimeout(() => { retry = null; getHistory(); }, 30_000);
      });
  }
  return h;
}

// 資料到了（或更新了）就呼叫 cb(h)；已經有資料時馬上呼叫一次。給展示模式以外的面板用（例如輪動警示）
export function onHistory(cb) {
  subs.add(cb);
  if (h) cb(h);
  getHistory();
  return () => subs.delete(cb);
}

// 最近一次抓取失敗的原因（沒有失敗是 null），給畫面顯示「資料載入失敗」用
export const historyError = () => error;
