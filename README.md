# Watch Later Cleaner for YouTube

批次清理 YouTube「稍後觀看」與自己的播放清單的 Chrome 擴充功能。稍後觀看塞了幾千部、YouTube 卻只能一部一部手動移除時，用這個篩選後一次清掉。

*A Chrome extension that bulk-removes videos from YouTube Watch Later (and your own playlists) by age, watch status, length, publish date and keywords. UI is in Traditional Chinese.*

![面板截圖](docs/screenshot.png)

## 安裝

還沒上架 Chrome 線上應用程式商店，請用「載入未封裝項目」安裝：

1. 下載這個專案：`git clone https://github.com/silas4336/watch-later-cleaner.git`，或按綠色 **Code → Download ZIP** 後解壓縮。
2. Chrome 開 `chrome://extensions`，打開右上角「開發人員模式」。
3. 按「載入未封裝項目」，選剛剛的資料夾。
4. 打開 <https://www.youtube.com/playlist?list=WL>，右下角會出現「稍後觀看清理」面板。

更新：`git pull`（或重新下載），再到 `chrome://extensions` 按這張卡片的重新整理圖示，然後重新整理 YouTube 頁面。

## 用法

1. 設定條件，按「預覽」：符合的影片會加紅框並顯示數量。
2. 想留備份可以按「匯出 CSV」。開頭是 = + - @ 的標題或頻道名稱會在前面補 `'`，避免試算表把它當公式執行。
3. 取消勾選「模擬（不實際刪除）」，按「刪除符合的」。
4. 刪完頁面會自動重新整理，上方總數就是最新的。按「停止」或在執行中切到 YouTube 的其他頁面，送出中的那一批送完就停；切走時不會重新整理你正在看的頁面。

條件全部同時成立才會被選中；沒設任何條件、或只填「排除（保留）含」，都不會選影片（排除只會把影片留下，要搭配至少一個選中的條件）。面板收起來後會記住，下次打開 YouTube 播放清單仍是收起的。數字欄位留白就是不限；填負數、小數筆數或不是數字的字會顯示錯誤，不會執行。

| 條件 | 說明 |
|---|---|
| 刪除最舊 N 部 | 依加入順序最舊的 N 部。只載入需要的部分，最快。 |
| 保留最新 N 部 | 刪掉最新 N 部以外的全部，需要載入整份清單。 |
| 觀看狀態 | 有看過（任何進度）／看完（≥ 90%）／沒看過 |
| 發布超過 N 天 | 依影片發布時間 |
| 長度小於／大於 N 分鐘 | 依影片長度 |
| 標題／頻道含 | 逗號分隔，符合任一個就選中 |
| 排除（保留）含 | 逗號分隔，符合任一個就不刪 |

執行設定：每批刪幾部（預設 100，上限 200）、每批間隔秒數（預設 3）。

## 運作方式

- 不模擬點選單，而是透過 YouTube 頁面自己的指令系統（`ytd-app.resolveCommand` + `playlistEditEndpoint`）一次送出一整批移除，並讀回應確認 `STATUS_SUCCEEDED`；失敗會把間隔加倍後重試。
- 驗證交給 YouTube 頁面本身處理，擴充功能不讀 cookie、不把任何資料送到其他地方。
- 執行時會把清單排序切成「新增日期（最舊）」，這個設定會保留在 YouTube 上，之後可以自己改回來。

實測（約 3,000 部的稍後觀看）：800 部約 32 秒刪完，每次都用重新整理後的總數核對，沒有遺漏。

## 限制

- 需要播放清單資料裡有 `setVideoId`（舊版版面）。部分帳號已換成新版版面，面板會直接顯示錯誤，不會誤刪。
- 分頁在背景也能執行，但 Chrome 會節流背景分頁，載入整份清單會慢很多（背景約每秒 10 部），放在前景會快很多。
- YouTube「已隱藏的無法播放影片」不在清單資料中，刪不到。
- 「發布超過 N 天」是解析畫面上的「N 年前／N years ago」文字，支援繁中、簡中、英文與日文介面；認不得的文字不會被這個條件選中。
- 使用的是 YouTube 未公開的內部介面，YouTube 改版時可能失效。

## 開發

測試（需要 Node 18 以上，不用安裝套件）：`tests/filters.test.js` 測篩選邏輯，`tests/panel.test.js` 用一個很小的假 DOM 跑整份 `content.js`，測面板與預覽、刪除、停止、匯出的流程。假 DOM 測不到真的 YouTube 頁面和 Chrome 的畫面，改完仍要在瀏覽器裡實際試一次。

```
node --test
```

視覺回歸與實際瀏覽器測試（`tests/visual/`，需要安裝開發套件 `@playwright/test` 和它的 Chromium）：測試會把 YouTube 播放清單網址接到假頁 `tests/visual/fixture.html`，其他對外請求全部擋掉，不會連到真的 YouTube。

```
npm install
npx playwright install chromium
npm run test:visual:update   # 第一次：拍基準截圖，存在 tests/visual/*-snapshots/
npm run test:visual          # 之後：和基準比對，報告在 playwright-report/
```

改了外觀後先看 `playwright-report/` 的差異，確定是想要的變化再執行 `npm run test:visual:update` 更新基準並 commit。基準截圖依作業系統分開存（字型不同）。`npm install` 只裝開發用的套件，擴充功能本身不依賴它們；資料夾裡多了 `node_modules/` 也照樣可以「載入未封裝項目」。

需要 Chrome 111 以上（內容腳本在頁面環境 `world: "MAIN"` 執行）。

## 免責聲明

本專案與 YouTube、Google 無關，非官方產品。移除影片無法復原，請先用預覽或匯出 CSV 確認。

## 授權

[MIT](LICENSE)
