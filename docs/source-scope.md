# RC6 來源與建置範圍

`macos-legacy` 保存 RC6 的 OneKey 原始碼、相關資源、合成回歸測試和建置設定。歸檔沿用官方 OneKey 0.7.4 歷史，再接一筆整理後的 RC6 快照。RC6 的原封裝與測試基準為本機產品修訂 `87ec309`（`0.1.0-beta.6`／build `0.1.101`）。授權檔、套件作者資訊、QQ 官方適配器 MIT 告知與 Pixelify Sans OFL 隨來源保留。

本分支提供原始碼參考。完整 RC6 封裝另依賴當時固定的外部套件、Dashboard wheel 和封裝輸入。這些資源、分發驗證工具、測試產物及發行工作流程保留在本機。依賴這些輸入的封裝及測試入口，在純來源快照中無法完整執行。原始安裝包的 SHA-256 及驗收結果只對原始產物有效。

在 arm64 Mac，原始建置使用 Xcode 命令列工具、Node、Bun 和 Python。可從 `package.json`、`bun.lock`、`resources/macos/` 與 `scripts/release/macos/` 查看工具鏈、固定 runtime 版本及封裝定義。純桌面程式碼可用 `bun install --frozen-lockfile` 和 `bun run check` 開始檢閱，這兩項在整理後的快照尚未重跑。依賴已歸檔資源的測試請參照個別入口。
