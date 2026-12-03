// 全市場歷史衍生資料（欄位說明見 docs/history-data.md）。需要它的星系模式共用這一份，只抓一次。
// 本機版第一次會在背景補資料（status.ready 為 false），失敗或還沒補完時 30 秒後再抓一次。
const isStatic = () => document.querySelector('meta[name="tw-deck-mode"]')?.content === 'static';
let h = null, loading = false, nextAt = 0, error = null;

// 每一幀都可以呼叫：有資料就回傳，還沒有就回傳 null 並在背景抓
export function getHistory() {
  const done = h && (!h.status || h.status.ready);
  if (!done && !loading && performance.now() >= nextAt) {
    loading = true;
    fetch(isStatic() ? 'data/history.json' : '/api/history')
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
      .then((j) => { h = j; error = null; })
      .catch((e) => { error = e.message; })
      .finally(() => { loading = false; nextAt = performance.now() + 30_000; });
  }
  return h;
}

// 最近一次抓取失敗的原因（沒有失敗是 null），給畫面顯示「資料載入失敗」用
export const historyError = () => error;
