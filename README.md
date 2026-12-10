# MaiBot OneKey macOS

這是 [MaiBot OneKey](https://github.com/Mai-with-u/MaiBotOneKey) 在官方支援 macOS 前的獨立移植。官方推出 Mac 版後，這個移植已停止主要獨立開發。現階段以保存開發成果及供上游參考為主，沒有持續維護或更新承諾。日常安裝請使用 [官方發行版本](https://github.com/Mai-with-u/MaiBotOneKey/releases)。

## RC6 歸檔

RC6 是 Apple Silicon 內部測試版（`0.1.0-beta.6`，build `0.1.101`）。成果包括 macOS 桌面啟動器及 App 外的實例管理、官方 Core／Dashboard 整合、MacSafeUpdate、舊環境與資料的配對回復，以及官方 ZIP 資料移轉。這個分支提供整理過的 OneKey 原始碼、資源、合成測試及建置設定。原始 RC6 安裝包與本機實例資料保留在私人歸檔。

- [MacSafeUpdate](docs/macsafeupdate.md) · [配對回復](docs/paired-recovery.md) · [跨平台資料移轉](docs/cross-platform-transfer.md)
- [來源範圍與建置依賴](docs/source-scope.md) · [歷史驗證與限制](docs/verification.md)

## 七份上游補丁

V4 驗證了 OneKey 與 MaiBot 的整合方向，V5 將成果拆成七份可分開審查的補丁。

| 儲存庫 | 補丁 |
| --- | --- |
| OneKey | GitHub 發行附件摘要驗證、回復環境與快照保護、macOS NapCat 程序所有權、Host 重複停止、退出階段診斷 |
| MaiBot | Core Host 在 Bot 恢復後結束資料交易、Dashboard 在 Bot 暫停時保留資料移轉頁 |

退出階段診斷接續 NapCat 程序所有權補丁。[補丁索引](docs/upstream-contributions.md)

## 測試與 AI 揭露

OpenAI Codex 主導平台移植、修補、測試設計及大部分測試操作，包括本機 GUI 與受控實例的驗證。RC6 原始來源的既有紀錄為 Bun 663 通過、5 跳過，Python 72 通過，另有型別檢查、Electron 建置及同一台 Apple Silicon Mac 的 Finder 安裝和隔離實例驗證。V5 分別記錄 OneKey 71、Core 11、Dashboard 9 項通過。這些是各自歷史基準的結果。公開快照及新貢獻分支於歸檔時只做靜態審查與重放核對。

現有證據沒有涵蓋完整人工程式碼審查、乾淨 Mac／登入自啟、Developer ID／公證、正式簽署自更新、真實 QQ／模型服務或 Mac → Windows 實機往返。RC6 原生匯入以零訊息、零會話的結果結案，非空 Dashboard 歷史留待驗證。歷史偶發慢停的根因仍未定位。

## 授權

沿用原 OneKey 作者及 [GPL-3.0-only](LICENSE)。原始作者與上游貢獻者資訊保留於官方提交、套件及各元件的授權告知。下游移植由 HSUAN. 發起，OpenAI Codex 主導實作。第三方軟體依其各自授權提供。[第三方告知](resources/macos/THIRD_PARTY_NOTICES.md)
