# MacSafeUpdate

MacSafeUpdate 管理 MaiBot Core 與 Dashboard 的更新。OneKey App 自身替換走另一條流程。

1. 依相容性政策選擇 Core、Dashboard、SDK 和來源。先在獨立 Python 環境安裝候選，檢查套件版本、依賴及必要資源。
2. 由資源操作鎖協調更新、匯入和回復。確認受管 Host／Bot 停止後取得工作區租約，建立資料快照，讓候選環境在工作副本驗證。
3. 核對候選工作區、認證和健康狀態。交易記錄先落盤，再切換部署指標。狀態持續記錄到候選活化完成。
4. 中斷或候選健康檢查失敗時，依交易階段核對部署指標與資料歸屬，再恢復配對。交易或身分無法判讀時保留回復資源。

原始 RC6 的本機證據包括 Core 1.3.19 同版驗證、更新至 1.4.3、再回復舊配對。先前 QA95 的 1.4.3 → 1.4.9 為獨立證據。官方 OneKey 0.9.4 提供 Mac 版，與 RC6 交易欄位及回復參照存在差異。使用工作區副本驗證相容接管前，請保留原始工作區及其回復鏈。

[更新入口](../src/main/services/macos-safe-update.ts) · [工作區更新](../src/main/services/macos-workspace-update.ts) · [交易日誌](../src/main/services/macos-update-journal.ts) · [配對回復](paired-recovery.md)
