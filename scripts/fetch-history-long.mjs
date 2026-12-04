// 補抓輪動回測用的長期歷史資料（data/history-long/，不進 git）。規格見 docs/specs/rrg-backtest.md。
//
//   node scripts/fetch-history-long.mjs                    # 補最多 250 個交易日（約 22 分鐘），由新到舊
//   node scripts/fetch-history-long.mjs --max-days 1500    # 一次補完（5 年約 2 小時）
//   node scripts/fetch-history-long.mjs --from 2023-01-01  # 改起始日
//   node scripts/fetch-history-long.mjs --status           # 只看目前有多少，不連網
//
// 中斷（Ctrl+C）沒關係：每天寫入成功才算完成，重跑只補缺的日期。被證交所／櫃買擋下時會自動停下，隔一段時間再跑。
import { updateHistoryLong, updateExRights, longStatus, LONG_PARAMS } from '../lib/history-long.mjs';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const from = opt('--from', LONG_PARAMS.from);
const maxDays = Number(opt('--max-days', LONG_PARAMS.maxDays));
const gapMs = Number(opt('--gap', LONG_PARAMS.gapMs));
if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !(maxDays >= 0) || !(gapMs >= 3000)) {
  console.error('參數錯誤：--from YYYY-MM-DD、--max-days 非負整數、--gap 至少 3000（毫秒）');
  process.exit(1);
}
const log = (m) => console.log(`[${new Date().toLocaleTimeString('zh-TW', { hour12: false, timeZone: 'Asia/Taipei' })}] ${m}`);

if (!args.includes('--status')) {
  await updateExRights({ from, gapMs, log });
  const r = await updateHistoryLong({ from, maxDays, gapMs, log });
  if (r.stopped) process.exitCode = 2;
}
const s = await longStatus({ from });
console.log(`現有 ${s.days} 天（${s.first ?? '—'} ～ ${s.last ?? '—'}），${s.mb} MB；休市 ${s.closed} 天；還沒補 ${s.pending} 天` +
  (s.missingTpex.length ? `；缺櫃買 ${s.missingTpex.length} 天` : '') + `；除權息表 ${s.exRights.length} 個檔案`);
