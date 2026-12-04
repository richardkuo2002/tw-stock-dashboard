# 全市場歷史資料（`lib/history.mjs`）

給星系新模式（類股輪動、連動分群、籌碼三維、持股疊加）使用的共用資料層。這份文件說明怎麼拿到資料、每個欄位的意思和計算方式。

## 怎麼拿

| 版本 | 位置 | 說明 |
| --- | --- | --- |
| 本機 `node server.mjs` | `GET /api/history` | 第一次呼叫會在背景補 70 天（本機約 9 分鐘、GitHub runner 約 12 分鐘），補完前先回傳已有的部分，`status.ready` 為 `false`。之後每 30 分鐘最多檢查一次有沒有新的日期。 |
| 靜態版（GitHub Pages） | `data/history.json` | 由 `scripts/build-static.mjs` 產生。`data/meta.json` 的 `history` 欄位有摘要（資料日、天數、請求數）。 |

這份資料沒有放進 `snapshot.json`，因為大小約 500 KB～1 MB，前端切到需要它的模式時再載入即可：

```js
const isStatic = document.querySelector('meta[name="tw-deck-mode"]')?.content === 'static';
const h = await fetch(isStatic ? 'data/history.json' : '/api/history').then((r) => r.json());
```

本機版多一個 `status` 欄位：`{ updating, days, target, ready, lastUpdate }`。`ready` 是 `false` 時，`returns`、`corr` 可能是 `null`（不到 60 天），產業輪動至少要 30 天左右才有值。

產業分類來自 FinMind（`sources.industries()`，24 小時快取，失敗時沿用舊資料）。完全拿不到時所有股票都是「其他」，`industries` 會是空陣列，分群的 `label` 也會是「其他」；前端要能處理這種情況。

## 原始資料（每天一個檔案）

`data/history/YYYY-MM-DD.json`（不進 git；GitHub Actions 用 `actions/cache` 保留）：

```json
{ "v": 1, "date": "2026-12-02", "taiex": 41252.01, "missing": [],
  "fields": ["id","name","mkt","close","chg","vol","val","foreign","trust","dealer"],
  "rows": [["2330","台積電",0,2310,30,30189343,69851855069,6172426,-347795,-402291], ...] }
```

- `mkt`：0 上市、1 上櫃。只收四碼一般股票（不含 ETF、權證）。當天沒成交的不列。
- `chg`：官方漲跌（元）；除權息等不比價的日子是 `null`。
- `vol` 成交股數、`val` 成交金額（元）。
- `foreign` / `trust` / `dealer`：外資（含外資自營商）、投信、自營商（自行買賣＋避險）淨買超**股數**；沒有法人交易的是 0。
- `missing`：過去日期裡櫃買官方回「沒有資料」的部分（正常應該是空陣列）。
- `data/history/closed.json`：確認過的休市日（平日但證交所沒有行情），不會再去問。

### 來源

| 資料 | 端點 |
| --- | --- |
| 上市行情＋加權指數 | `https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=YYYYMMDD&type=ALLBUT0999&response=json` |
| 上市三大法人 | `https://www.twse.com.tw/rwd/zh/fund/T86?date=YYYYMMDD&selectType=ALLBUT0999&response=json` |
| 上櫃行情 | `https://www.tpex.org.tw/www/zh-tw/afterTrading/otc?date=YYYY/MM/DD&type=EW&response=json` |
| 上櫃三大法人 | `https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade?type=Daily&sect=EW&date=YYYY/MM/DD&response=json` |

### 抓取規則

- 每個網站一條佇列，兩次請求至少隔 3 秒；證交所和櫃買各自進行。失敗重試 3 次，間隔 5、20、60 秒。回應不是 JSON（被擋時常見）也算失敗。
- 週末不問；平日證交所回「沒有符合條件的資料」且已經是過去的日期，記成休市日。
- 只補缺的日期，抓過的不重抓；磁碟上最多保留 100 天。
- 今天：台灣時間 14:00 以前不抓；之後要上市行情、上市法人、上櫃行情、上櫃法人四個都有才寫檔，否則下次再試（法人通常 15:00～16:00 才齊）。
- 過去的日子：上市行情和上市法人一定要有；某天失敗（網路錯誤）就不寫檔，下次再補。

## 衍生資料（`/api/history`、`data/history.json`）

```text
{
  v, generatedAt, asOf,            // asOf：最新資料日
  dates: [...70 個交易日],
  params: {...},                   // 下面所有參數（PARAMS）
  benchmark: { name: '發行量加權股價指數', close: [...對齊 dates] },
  stockFields: [...], stocks: [[...], ...],   // 每檔一列，欄位順序看 stockFields
  liquidCount,                     // 流動股檔數
  returns: { dates: [...60], unit: '0.01%', series: { '2330': [123, -45, ...], ... } },
  industries: [...],
  stockRrg: { dates: [...], data: { id: [x, y, ...] } },
  corr: { n, eigen, clusters: [...], nodes: [...], outliers: [...] }
}
```

### `stocks`（今天有成交的全部股票，依成交值由大到小）

| 欄位 | 說明 |
| --- | --- |
| `id`, `name`, `mkt` | 代號、名稱、0 上市／1 上櫃 |
| `ind` | 產業（`sources.industries()`，沒有分類的是「其他」） |
| `close`, `pct` | 收盤價、今天漲跌幅（%） |
| `val`, `avgVal20` | 今天成交值、近 20 日平均成交值（元） |
| `volRatio` | 20 日量比：今天成交股數 ÷ 前 20 個交易日（不含今天）平均成交股數 |
| `foreignStreak`, `trustStreak` | 外資、投信連買（正）／連賣（負）天數，到今天為止；淨買超 0 或缺資料就中斷 |
| `foreign5`, `foreign20` | 近 5、20 個交易日外資淨買超**金額**（元）＝ Σ 每日淨買超股數 × 當日收盤 |
| `trust5`, `trust20` | 同上，投信 |
| `foreignToday` | 今天外資淨買超金額（元） |

前端可以這樣轉成物件：`const S = h.stocks.map((r) => Object.fromEntries(h.stockFields.map((f, i) => [f, r[i]])));`

### `returns`：60 日日報酬

- 只收流動股：近 20 日平均成交值 > 5,000 萬元，且最近 60 天裡至少 54 天有成交（沒成交的那天報酬記 0）。
- 日報酬 ＝ 官方漲跌 ÷（收盤 − 官方漲跌）。官方漲跌已經處理除權息；沒有官方漲跌的日子（除權息、上櫃「除息」）改用前一個交易日收盤計算。
- 單位是 0.01%，整數（`123` 代表 +1.23%）。`returns.dates` 是對應的 60 個日期。

### `industries`：產業指數與輪動（RRG）

每個產業一筆（至少 3 檔、不含「其他」），依今天成交值排序：

| 欄位 | 說明 |
| --- | --- |
| `name`, `count`, `value` | 產業名稱、今天有成交的檔數、今天成交值 |
| `index` | 產業指數（對齊 `dates`，第一天 = 100） |
| `pct`, `pct20` | 產業指數今天、近 20 日漲跌幅（%） |
| `rsRatio`, `rsMomentum` | 今天的 JdK RS-Ratio、RS-Momentum（100 為中心） |
| `quadrant` | `leading`（領先：右上）、`weakening`（轉弱：右下）、`lagging`（落後：左下）、`improving`（改善：左上） |
| `trail` | 最近 10 天的軌跡 `[{ date, x: rsRatio, y: rsMomentum }]`，舊到新 |

**產業指數**：成交值加權。第 t 天產業報酬 ＝ Σ(個股報酬 × 個股當天成交值) ÷ Σ 個股當天成交值，指數 ＝ 前一天指數 × (1 + 產業報酬)。

**JdK RS-Ratio／RS-Momentum**（JdK 原始公式沒有公開，這裡用常見的開源近似算法）：

1. 相對強度 `RS_t = 100 × 產業指數_t ÷ 加權指數_t`（加權指數也先換算成第一天 = 100）
2. `RS-Ratio_t = 100 + (RS_t − 平均(RS, 14 天)) ÷ 標準差(RS, 14 天)`
3. `ROC_t = 100 × RS-Ratio_t ÷ RS-Ratio_(t−1)`
4. `RS-Momentum_t = 100 + (ROC_t − 平均(ROC, 14 天)) ÷ 標準差(ROC, 14 天)`
5. 兩者最後各做 3 日 EMA 平滑，讓軌跡不要太抖。

參數：`rsWindow = 14`、`rsMomLag = 1`、`rsSmooth = 3`、`trailDays = 10`。數值大約落在 97～103，100 是和大盤一樣。

### `stockRrg`：個股 RRG（輪動圖點進某個類股時用）

近 20 日平均成交值至少 `stockRrgMinValue`（1000 萬元）的股票，每檔算一組和產業完全相同的 JdK RS-Ratio／RS-Momentum。個股指數＝每天的報酬連乘（沒有成交的日子當作 0%）。

```json
"stockRrg": { "dates": ["2026-11-20", …, "2026-12-03"], "data": { "2330": [100.21, 99.87, …, 100.44, 99.54] } }
```

- `dates`：最近 `trailDays`（10）個交易日，舊到新。
- `data[id]`：`[x, y, x, y, …]` 交錯排列，對齊 `dates`；算不出來的是 `null`。最後一組就是今天的位置，前面是軌跡。今天算不出來的股票不列。
- 2026-12-03 的資料約 1,000 檔，讓 `history.json` 大約多 140 KB。

### `corr`：相關性、3D 座標、分群、脫隊股

只對流動股計算。`n` 是檔數，`eigen` 是 3 個座標軸的特徵值（越大代表那個軸越重要）。

**`nodes`**（每檔一筆）：

| 欄位 | 說明 |
| --- | --- |
| `id` | 代號 |
| `top` | 60 日報酬相關係數最高的 5 檔 `[[id, ρ], ...]`（用原始報酬） |
| `beta` | 對市場（流動股等權平均報酬）的 β |
| `cluster` | 分群編號（對應 `clusters[i].id`） |
| `xyz` | 3D 座標，已縮放到 −1～1 |

**殘差**：每檔 60 日報酬先扣掉 `β × 市場報酬`，只留下「不是大盤造成的」部分。全部股票都跟大盤一起動，不扣掉的話所有股票會擠成一團。分群和 3D 座標都用殘差；`top` 用原始報酬，比較直覺。

**3D 座標**：古典 MDS。距離定義為 `d = √(2(1 − ρ))`（ρ 是殘差相關係數），等同把相關矩陣雙重置中後取前 3 個特徵向量 × √特徵值。越相關的股票座標越近。

**分群**：球面 k-means（向量是標準化後的殘差報酬，內積就是相關係數），k = 20，k-means++ 初始化，亂數種子用 `asOf` 日期，同一份資料每次結果一樣。空的群會拿掉，編號依大小重排（0 最大）。

已知現象：扣掉大盤後，電子股的差異很明顯，非電子的低 β 股票（金融、航運、部分生技、營建）殘差很像，常聚成一個較大的群（2026-12-03 的資料是 69 檔，流動金融股 23 檔全部在這一群）。畫面上可以用 `label`／`industries` 看出它是「非電子防禦群」。

**`clusters`**：

| 欄位 | 說明 |
| --- | --- |
| `id`, `size` | 編號、檔數 |
| `label`, `labelShare` | 群內最多的產業、佔比 |
| `industries` | 群內前 4 大產業 `[[產業, 檔數], ...]` |
| `avgCorr` | 群內兩兩原始報酬相關係數平均 |
| `todayMean`, `todaySd` | 群內今天漲跌幅的平均與標準差（%） |
| `centroid` | 群的 3D 中心 |
| `members` | 成員代號，依今天成交值排序 |

**`outliers` 脫隊股**：同時符合以下條件的股票，依 |z| 排序：

- 所屬分群至少 5 檔，而且今天平均漲跌幅絕對值 ≥ 0.5%
- 它的方向和分群相反（分群平均漲它跌：`direction = 'down-in-up'`；分群平均跌它漲：`'up-in-down'`）
- `z = (它今天漲跌幅 − 分群平均) ÷ 分群標準差`，|z| ≥ 2

每筆：`{ id, name, ind, cluster, clusterLabel, pct, clusterMean, z, direction }`。

## 參數（`PARAMS`，在 `lib/history.mjs`）

| 參數 | 預設 | 說明 |
| --- | --- | --- |
| `days` | 70 | 補足／計算的交易日數 |
| `gapMs` | 3000 | 同一個網站兩次請求的最小間隔 |
| `dayConcurrency` | 3 | 同時處理幾天（每天先抓上市行情，有開盤才抓其他三個） |
| `retLen` | 60 | 報酬序列長度 |
| `liquidValue` | 5e7 | 流動股：近 20 日平均成交值門檻 |
| `liquidMinDays` | 54 | 流動股：60 天至少幾天有成交 |
| `volRatioDays` | 20 | 量比的平均天數 |
| `rsWindow`, `rsMomLag`, `rsSmooth`, `trailDays` | 14, 1, 3, 10 | RRG |
| `stockRrgMinValue` | 1e7 | 個股 RRG：近 20 日平均成交值門檻（元） |
| `topCorr` | 5 | 每檔列幾個最相關的 |
| `clusters` | 20 | k-means 的 k |
| `outlierZ`, `outlierClusterMove`, `outlierMinCluster` | 2, 0.5, 5 | 脫隊股條件 |

## 長期歷史資料（`lib/history-long.mjs`，輪動回測用）

給輪動回測（規格：`docs/specs/rrg-backtest.md`）用，和上面最近 70 天的資料分開存放，不影響畫面。

```bash
node scripts/fetch-history-long.mjs                  # 補最多 250 個交易日（約 22 分鐘），由新到舊
node scripts/fetch-history-long.mjs --max-days 1500  # 一次補完 2021-11 起的 5 年（約 2 小時）
node scripts/fetch-history-long.mjs --status         # 只看目前有多少，不連網
```

- `data/history-long/YYYY-MM-DD.json`（不進 git）：`{ v, date, taiex, taiexTR, fields: ['id','mkt','open','close','chg','val'], missing, rows }`。`taiexTR` 是發行量加權股價報酬指數（含息）。`chg` 規則和上面相同，除權息日是 `null`。
- `names.json`：代號 → 最近一次看到的名稱；`closed.json`：休市日。
- `exrights/<twse|tpex>-<年>.json`：除權息參考價 `[[日期, 代號, 除權息前收盤價, 參考價], ...]`，來源是證交所 `exRight/TWT49U`、櫃買 `bulletin/exDailyQ`，每年每個市場 1 次請求。
- 只抓 2 個端點（證交所 MI_INDEX、櫃買行情，不抓法人），每個網站間隔 5 秒；被擋（非 JSON、HTTP 403/429）3 次就整批停下，結束碼 2。中斷後重跑只補缺的日期。
- 含息日報酬 `dailyReturn()`：有官方漲跌用官方漲跌；除權息日用「收盤 ÷ 參考價 − 1」；都沒有才用前一天收盤。超過 ±11% 的（減資、恢復交易、新上市）當作無效。
