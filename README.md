# 台股戰情室 // TW-QUANT DECK

台股盤後儀表板：大盤、三大法人、產業輪動、國際連動和自選股訊號集中在同一個畫面，全部使用真實公開資料，不需要安裝任何套件（只要 Node.js 20 以上）。

線上版（每個交易日收盤後自動更新）：<https://richardkuo2002.github.io/tw-stock-dashboard/>

![台股戰情室整體畫面](docs/images/overview.png)

```bash
node server.mjs
# 開 http://localhost:5173
```

## 面板

| 面板 | 內容 | 資料來源 |
|---|---|---|
| 頂部列 | 加權、櫃買、成交值、外資、匯率、漲跌家數 | FinMind、證交所、櫃買中心 |
| 日 K 線 | 指數或個股，MA5/20/60、成交量、外資買賣超 | FinMind |
| 市場星系 | 全部上市櫃股票依產業聚成星團，紅漲綠跌，大小＝成交值 | 證交所 MI_INDEX、櫃買 OpenAPI、FinMind 產業分類 |
| 自選股訊號 | 站上月線、多頭排列、量增、突破 20 日高、外資／投信連買 | FinMind |
| 三大法人、融資餘額 | 全市場 20～40 日 | FinMind |
| 外資買賣超排行 | 上市個股 | 證交所 T86 |
| 異常量價、漲跌分佈、產業熱力 | 全市場當日 | 證交所、櫃買中心 |

## 中間主面板與國際連動

畫面中間最大的區塊是有分頁的主面板：「國際連動」（預設）、「我的持股」（只在本機、有持股檔時出現）、「展示模式」（市場星系，可以輪播：星系球、脈波牆，以及三種分析模式：類股輪動圖、連動分群加脫隊訊號、籌碼三維空間）。

### 展示模式的三種分析圖

| 類股輪動圖（`viz=rrg`） | 連動分群＋脫隊訊號（`viz=cluster`） | 籌碼三維空間（`viz=chips`） |
|---|---|---|
| ![類股輪動圖](docs/images/rrg.png) | ![連動分群與脫隊訊號](docs/images/cluster.png) | ![籌碼三維空間](docs/images/chips.png) |
| 橫軸是相對大盤的強度，縱軸是強度的變化。右上「領先」代表比大盤強而且還在加速，尾巴是最近 10 天的軌跡。 | 扣掉大盤影響後，走勢越像的股票靠得越近，自動分成 20 群。黃框是「脫隊股」：今天和同群反方向。 | 三個軸是外資買超、投信買超、20 日量比。左上列出「土洋同買＋量增」的股票。 |

- 網址參數 `?view=intl|portfolio|showcase` 指定開場分頁，例如 `/?view=showcase&viz=rrg&auto=0`。星系的 `?viz=`（`sphere`、`wall`、`rrg`、`cluster`、`chips`）、`&auto=` 照常可用。
- 只看特定產業：展示模式工具列的「產業 ▾」按鈕打開產業清單，可以多選，也有「全選」「清除」和每列的「只看」。選了之後五種模式都只畫選定產業的股票（其他股票直接不畫）：輪動圖只畫選定的類股，分群的群與脫隊股、籌碼左上的清單也只算選定的產業（籌碼的座標刻度維持用全市場算，篩選前後位置可以比較）。清單上方的「只看持股＋自選」（靜態版是「只看自選股」）只畫持股和自選股。
  ![展示模式只看半導體業與電子零組件業（籌碼三維空間，右側是產業清單）](docs/images/industry-filter.png)
- 產業篩選記在網址 `&ind=` 和這台瀏覽器（localStorage），重新整理、全螢幕錄影、輪播換模式時都不變。可以直接寫在網址：`&ind=半導體業,電子零組件業`（產業名稱用逗號分隔，名稱照產業清單上的寫法；打錯的名稱會被忽略）、`&ind=mine`（只看持股＋自選股）、`&ind=all`（全部產業）。網址有 `&ind=` 時以網址為準。
- 展示模式的「全螢幕」按鈕會把星系放大到整個畫面方便錄影，按 Esc 或再按一次回來。切到其他分頁時星系會停止繪圖。
- 放大縮小與平移（五種模式、全螢幕、產業篩選、持股／自選股疊加都可以用）：
  - 縮放：滑鼠滾輪、觸控板雙指捏合、手機雙指捏合，以游標（或兩指中間）為中心；也可以按右下角的「－」「＋」，或鍵盤 `+`／`-`。倍率 1～8 倍。
  - 平移：放大後，脈波、輪動這兩種平面圖直接拖曳；星系、分群、籌碼這三種立體圖拖曳仍是旋轉，平移改用 Shift＋拖曳或右鍵拖曳（手機用雙指拖）。
  - 重設：按右下角的倍率數字、雙擊空白處，或按 `0`。切換模式（包括輪播）時也會自動回到 1 倍。
  - 放大後股票之間的距離拉開，原本擠在一起放不下的個股名稱會跟著顯示出來（放得越大標得越多）；角落的清單（分群的脫隊股、籌碼的排行）固定在畫面上不跟著移動。放大時星系球停止自動旋轉。

  | 1 倍 | 放大 3.7 倍：名稱跟著出現 |
  |---|---|
  | ![星系球 1 倍](docs/images/galaxy-zoom-before.jpg) | ![星系球放大 3.7 倍，原本藏起來的個股名稱都顯示出來](docs/images/galaxy-zoom-after.jpg) |
- 國際連動的內容與來源（後端 `lib/intl.mjs`，放在 snapshot 的 `intl` 欄位，靜態版也有）：

| 項目 | 來源 | 快取 |
|---|---|---|
| 費城半導體、那斯達克、S&P 500、道瓊、台積電 ADR（TSM）、VIX | FinMind `USStockPrice` | 30 分 |
| 美債 10 年期殖利率 | FinMind `GovernmentBondsYield` | 1 小時 |
| 台指期近月日盤、夜盤 | FinMind `TaiwanFuturesDaily` | 15 分 |
| ADR 溢價（TSM × USD/TWD ÷ 5 ÷ 2330 收盤 − 1） | 上面的 TSM ＋ 既有的匯率、2330 日線 | — |
| 美元指數、日經 225、韓國綜合 | Yahoo Finance 公開圖表 API（不需金鑰，FinMind 沒有這三項） | 30 分 |
| 隔夜費半 → 隔天加權（20／60 組散佈圖、相關係數） | 由費半與加權指數日線計算 | — |

- 日期一律是該市場當地日期：美股、美債標「美東」，美股 12/02 收盤＝台北 12/03 清晨。夜盤標的是「前一個交易日 15:00 到標示日 05:00」。
- 一次更新國際資料約打 8 次 FinMind（台積電日線、匯率與原本的面板共用快取），不會吃掉太多每小時 600 次的額度。

## 設定

- `config.json`：連接埠。
- 自選股：在「自選股訊號」面板按「＋ 新增」輸入代號（會顯示名稱讓你確認），每列右邊的「×」可以移除，最多 50 檔。
  - 本機版存在 repo 根目錄的 `watchlist.local.json`（已加進 `.gitignore`，格式 `["2330","0050"]`），存檔後訊號馬上重新計算，不用重開伺服器。沒有這個檔時自選股是空的。測試時可以用環境變數 `WATCHLIST_FILE` 指定別的檔案。
  - 公開版（GitHub Pages）預設是空的，清單只存在你這個瀏覽器的 localStorage，換瀏覽器或清除網站資料就會不見。訊號在瀏覽器裡用預先產生的個股資料計算（和本機版共用 `public/signals.js`），所以只能加成交值前 N 大的個股，其他的請用本機版。
- `.env`（選填）：`FINMIND_TOKEN=...`。FinMind 免費註冊就能拿到，可以提高每小時的請求上限。
- 快取放在 `data/cache/`，資料過期才會重抓；抓取失敗時會沿用舊資料。

## 部署到 GitHub Pages

GitHub Pages 只能放靜態檔，所以由 GitHub Actions 定時抓資料、產生 JSON，再連同前端一起發佈。網址：<https://richardkuo2002.github.io/tw-stock-dashboard/>

```bash
node scripts/build-static.mjs   # 本機產生 dist/，可以用任何靜態伺服器打開
```

- 輸出 `dist/`：`public/` 全部檔案、`data/snapshot.json`、`data/stock/<代號>.json`、`data/meta.json`。`dist/index.html` 會注入 `<meta name="tw-deck-mode" content="static">`，前端看到這個標記就改讀相對路徑的 `data/…`，不呼叫 `/api`。本機 `node server.mjs` 不受影響。
- 個股 K 線只預先產生「成交值前 N 大」（公開版的自選股訊號也是用這些資料算的）。FinMind 免費額度有限（每檔要打 2 次 API），預設沒有 token 時 N＝100，有 token 時 N＝250，可以用環境變數 `STOCK_TOP_N` 調整。點到沒有預先產生的個股時，K 線標題會顯示提示。
- 加權指數與全市場行情都抓不到時，建置會失敗，Pages 會保留上一版，不會發佈空白頁面；個別個股抓失敗只會跳過。
- Workflow：`.github/workflows/pages.yml`
  - 觸發：push 到 `main`、手動執行（Actions 頁面的 Run workflow）、週一到週五台灣時間 15:30 與 18:30 排程（GitHub 排程常會延遲幾分鐘到幾十分鐘）。PR 只跑 build 不部署。
  - 部署只在 `main` 上執行；其他分支手動執行時只會建置。
  - 選填：在 repo 的 Settings → Secrets and variables → Actions 新增 `FINMIND_TOKEN`。
  - 用 `actions/cache` 保留上次的 `data/cache/`，某個來源暫時抓不到時會沿用舊資料。
- Repo 的 Settings → Pages → Source 要設成「GitHub Actions」（已設定）。

## 我的持股（只在本機）

在本機執行 `node server.mjs` 時，可以在儀表板上看自己的持股損益。持股資料**只存在這台電腦**：

```bash
cp portfolio.example.json portfolio.json   # 再改成自己的持股
```

- `portfolio.json` 放在專案根目錄，已列入 `.gitignore`，不會被 commit；repo 裡只有假資料的 `portfolio.example.json`。
- 格式：`[{ "id": "2330", "shares": 1000, "cost": 1850, "date": "2026-05-12", "note": "" }]`。`shares` 單位是「股」（1 張 = 1000 股），`cost` 是每股買進價。同一檔可以寫好幾筆，代表分批買進。`date`、`note` 選填；ETF 不在全市場快照裡，可以加選填的 `name` 補上名稱。格式有錯時面板會列出第幾筆、哪個欄位要改。
- 改完存檔後按面板上的「重新讀取」或重新整理頁面即可，不用重開伺服器。要指到別的檔案可以設環境變數 `PORTFOLIO_FILE`。
- 損益是「現在全部賣出後的淨損益」：扣掉買進與賣出手續費 0.1425%、證交稅 0.3%（代號 00 開頭的 ETF 是 0.1%），未計券商折扣與最低手續費。
- 隱私防護：
  - `server.mjs` 只聽 `127.0.0.1`，同一個網路的其他電腦連不到；`/api/portfolio` 也會檢查 `Host` 必須是 localhost，擋掉 DNS rebinding。
  - GitHub Pages 靜態版不會載入 `lib/portfolio.mjs`，前端偵測到靜態版就不顯示「我的持股」。
  - `scripts/build-static.mjs` 會在建置前掃描 `public/`、建置後掃描 `dist/`：出現 `portfolio*.json`、`api/` 目錄，或內容像持股資料（同一個物件有 `shares` 和 `cost`），建置就失敗。
  - `public/portfolio-test.html` 是本機測試頁，不會被放進靜態版。
- 儀表板不會自己改寫你的持股檔。唯一的例外是有設定券商同步時，你在面板上按下「儲存」（填成本基準）或在確認框按「確定」（重複的那檔改用券商資料）；寫入前一定會先把原檔備份成 `.bak`，詳見 [docs/broker-sync.md](docs/broker-sync.md) 的〈在面板上填成本〉。

### 從券商 API 自動同步（選填）

如果你有自己券商的 API，可以寫一支「來源程式」輸出通用格式的 `state.json`，儀表板會依本機的 `broker-sources.json`（用受限 SSH 金鑰或讀本機檔案）取得股數，和 `portfolio.json` 合併顯示，成本由「起始成本＋成交帳本」推算。儀表板不內建任何券商的程式。格式、設定、成本算法和畫面狀態見 [docs/broker-sync.md](docs/broker-sync.md)（JSON Schema：[docs/broker-sync.schema.json](docs/broker-sync.schema.json)，設定範例：`broker-sources.example.json`）。沒有 `broker-sources.json` 時行為和上面完全一樣。

測試：`npm test`（`node --test`）。

## 限制

- 這是盤後資料（日線），不是盤中即時報價。盤中即時報價要接券商 API（例如永豐 Shioaji）。
- 上市個股約 14:00 以後才有當日資料，三大法人約 15:00 以後才有。
- 僅供研究，非投資建議。
