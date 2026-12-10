# Windows／macOS 資料移轉

RC6 沿用官方 Host／Dashboard 的 `maibot-data-archive` v1 ZIP。清單描述資料範圍、來源版本與成員，涵蓋選取的 Bot 配置、資料和插件。目標平台另備執行環境、登入狀態及原生依賴。跨平台匯入要檢查路徑分隔符、絕對路徑、Windows 保留檔名、大小寫衝突與插件的相對路徑。

新實例匯入先驗證 ZIP 格式、成員、容量、路徑、版本配對和摘要，再將資料交給官方 Host 匯入未註冊的候選工作區。通過配置、健康及資料檢查後才登記新實例。匯入與 Core 更新使用分開的交易記錄，原始 ZIP 與來源實例保持獨立。流程中斷時依交易進度檢查工作區歸屬、檔案與登記狀態。

- **RC6，Mac 上的官方匯出與新實例匯入。** ZIP 有 25 個成員。原生切換、獨立登入及聊天室連線通過。最終原生紀錄為零訊息、零會話。
- **QA93，Windows → Mac。** 歷史隔離驗證以 Core 1.4.3 執行，新實例在重開前後均呈現 6 條合成訊息、1 個會話。驗收範圍限於該資料和版本配對。
- **V4／V5。** 在受控的資料及認證環境測試 Host 的 ZIP 交易和 Bot 恢復，並以受控前端測試核對移轉頁的存續。Mac → Windows 實機、完整往返及既有實例的跨平台覆寫仍需另外驗證。

[原生匯入入口](../src/main/services/macos-data-import.ts) · [匯入工具](../resources/macos/import-data.py) · [Host 入口](../resources/macos/host-entry.py)
