# 謙進客戶上傳頁面（前端草稿）

純 HTML + CSS + 原生 JavaScript，不需安裝或打包。上線時把 `public/` 整個放到 Linode，由 Caddy 提供。

## 本機測試
需要 Node.js（只有測試用，正式環境不需要）：

    node dev/mock-server.js

開 http://localhost:8080 。客戶名稱填 `test429`、`test507`、`testflaky`、`test400` 可測「太頻繁」、「空間不足」、「斷線續傳」、「後端擋檔案類型」。開 http://localhost:8080/mock/down?on=1 可模擬 Google 連不上（`on=0` 恢復）。

## 前端與後端的約定

正式規格以後端的 `/mnt/project-files/backend/CLAUDE.md` 為準，前端已照它實作：

1. `POST /api/batches`，送 `{ customerName, files:[{name,size,mimeType}] }`，
   回傳 `{ token, folderName, uploads:[{name,size,uploadUrl}] }`。
   錯誤格式 `{ error, message }`：429 → 「上傳太頻繁，請稍後再試」；507 → 「目前無法上傳，請聯絡我們」；
   400 `file_type_not_allowed`（附 `rejected`）→ 列出檔名；其他 400 → 顯示後端的 message。
2. 瀏覽器用 `PUT` 分段（每段 8 MB，`Content-Range`）直接傳到 uploadUrl；中斷時用 `bytes */總大小` 詢問進度後續傳。
3. `POST /api/batches/complete`，送 `{ token }`（可重複呼叫，後端會去重複）。

部分檔案失敗時按「開始上傳」重試：沿用同一批的 token 與 uploadUrl，先問 Google 收到多少再接著傳；只有網址回 404/410 或超過 23 小時才開新的一批。重試期間客戶名稱會鎖住。

前端也會先擋：白名單外的檔案、空檔案、同批檔名重複（不分大小寫）、一次超過 50 個檔案。

## 已知待定
- 單檔大小上限尚未決定（目前不限）。
