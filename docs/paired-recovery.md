# 配對回復

回復單位是同一實例的 Core 執行環境、Dashboard 配對及更新前的資料快照。部署指標、實例身分、環境、快照和交易階段都要對得上，才能套用回復。回復上一代時，更新後的活動資料由交易流程先行保存。舊快照接回後，應核對認證、配置、插件以及資料庫內容。

停機快照與比對要保留完整 SQLite 檔案集，包括當時存在的 WAL／SHM。例行清理需保留目前代次、上一可回復代次，以及進行中或仍需回復的交易所引用的環境和資料。遇到無法辨識的記錄時應停止相關清理。

V4 驗證相容判斷與回復引用保護，V5 將引用保護拆成獨立補丁。官方 OneKey 0.9.4 的相容接管只做過範圍有限的收斂評估。完整遷移、原生故障驗證及簽署後的 App 更新仍有待實測。

[回復服務](../src/main/services/deployment-recovery.ts) · [更新快照](../src/main/services/macos-update-snapshot.ts) · [工作區更新](../src/main/services/macos-workspace-update.ts)
