# 歷史驗證

| 範圍 | 原基準與既有結果 |
| --- | --- |
| RC6 自動化 | `87ec309` 的 Bun 663 通過、5 跳過、0 失敗，Python 72 通過。型別檢查、Electron 建置、arm64 App／DMG 與來源綁定通過。 |
| RC6 Apple Silicon 本機 | Finder 拖裝、隔離 Launch Services 啟動、首次部署、官方 ZIP 匯出／匯入新實例、登入及正常退出有紀錄。最終原生匯入紀錄為零訊息、零會話。 |
| RC6 Legacy 更新回復 | Core 1.3.19 同版核對、更新至 1.4.3、再配對回復。配置、資料及登入保留。 |
| V4／V5 | 既有焦點測試包括受控的下載及摘要、程序和服務停止、回復參照、經認證的 Host ZIP 交易與 Dashboard 生命週期。V5 OneKey 71、Core 11、Dashboard 9 項通過，OneKey 型別及 Electron 建置、Dashboard 型別檢查亦通過。 |

原 RC6 App 採 ad-hoc 簽章。Developer ID、公證、正式簽署自我更新、乾淨 Mac、Dock 冷啟動與登入自啟缺完整驗收。真實模型與 QQ 端到端訊息、Mac → Windows 實機及完整往返也未驗證。一次 RC6 聊天室在線的正常退出約 2.15 秒，歷史約 81 秒的偶發慢停仍未定位。

Codex 主導實作及上述測試工作。隔離 GUI 操作、合成夾具以及受控服務測試的結果，僅適用於各自場景。這次 GitHub 歸檔沿用原紀錄，沒有重跑大型測試，也沒有新增人工驗收結論。
