# RC6 來源與建置範圍

`macos-legacy` 保存 RC6 的 OneKey 原始碼、相關資源、合成回歸測試和建置設定。歸檔沿用官方 OneKey 0.7.4 歷史，再接一筆整理後的 RC6 快照。RC6 的原封裝與測試基準為本機產品修訂 `87ec309`（`0.1.0-beta.6`／build `0.1.101`）。授權檔、套件作者資訊、QQ 官方適配器 MIT 告知與 Pixelify Sans OFL 隨來源保留。

本分支提供原始碼參考。完整 RC6 封裝另依賴當時固定的外部套件、Dashboard wheel 和封裝輸入。這些資源、分發驗證工具、測試產物及發行工作流程不全在 Git 分支內；部分材料仍留存本機。依賴這些輸入的封裝及測試入口，在純來源快照中無法完整執行。原始安裝包的 SHA-256 及驗收結果只對原始產物有效。

在 arm64 Mac，原始建置使用 Xcode 命令列工具、Node、Bun 和 Python。可從 `package.json`、`bun.lock`、`resources/macos/` 與 `scripts/release/macos/` 查看工具鏈、固定 runtime 版本及封裝定義。純桌面程式碼可用 `bun install --frozen-lockfile` 和 `bun run check` 開始檢閱，這兩項在整理後的快照尚未重跑。依賴已歸檔資源的測試請參照個別入口。

## 公開歸檔版的對應來源

[RC6 Public Archive](https://github.com/tomoya034/MaiBotOneKey/releases/tag/rc6-public-archive) 是原 RC6 的隱私清理、授權補充及重新封裝版本，並非新功能版本。請使用發行頁的[專用對應來源 ZIP](https://github.com/tomoya034/MaiBotOneKey/releases/download/rc6-public-archive/MaiBot-OneKey-macOS-RC6-Public-Archive-Source.zip)，其中包含 OneKey 對應來源與建置材料、四組 Dashboard 可編輯來源及建置配方、隨附 FFmpeg 的指定來源、補丁及建置參數。另附[第三方授權告知](https://github.com/tomoya034/MaiBotOneKey/releases/download/rc6-public-archive/RC6-Third-Party-Notices.zip)與 [SHA-256](https://github.com/tomoya034/MaiBotOneKey/releases/download/rc6-public-archive/SHA256SUMS.txt)。GitHub 自動產生的 Source code 封存不等於這份對應來源。公開版未重新完整建置並驗證逐位元可重現性；其摘要和針對性測試紀錄與原 RC6 分開保存。
