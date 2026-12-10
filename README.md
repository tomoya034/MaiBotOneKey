# MaiBot OneKey macOS — 非官方移植成果歸檔

[繁體中文](README.md) · [简体中文](README.zh-CN.md) · [English](README.en.md)

**非官方開發成果留存｜Apple Silicon（arm64）｜GPL-3.0-only**

> 本專案是 [Mai-with-u/MaiBotOneKey](https://github.com/Mai-with-u/MaiBotOneKey) 的個人衍生移植，並非官方發行、背書或技術支援管道。官方已有 macOS 版本，日常使用請前往 [官方 Releases](https://github.com/Mai-with-u/MaiBotOneKey/releases)。本庫僅留存既有成果，目前暫無繼續開發或維護計畫。

## 開發背景

在官方支援 macOS 之前，我基於 OneKey 進行 Apple Silicon 移植，並探索更新回復及跨平台資料移轉。官方推出 Mac 版後，我暫無繼續開發這個移植的計畫，因此將當時完成的成果放在這裡，有需要的人可以自行參考、研究或依授權取用。感謝原專案的開發者與貢獻者。

原始內部測試版 RC6：`0.1.0-beta.6`（build `0.1.101`），產品修訂 `87ec309`。公開來源為經整理的修改快照 `6fe1cae`，歸檔日期 **2026-12-10**；並非原封裝的逐位元副本。

## 歷史測試版本

RC6 是當時完成的內部測試版本，並非新的產品發行。[RC6 Public Archive（Pre-release）](https://github.com/tomoya034/MaiBotOneKey/releases/tag/rc6-public-archive) 已公開留存，僅清理私人建置路徑、補齊授權告知及重新簽章封裝，未新增功能。此版本僅適用 Apple Silicon（arm64），採 ad-hoc 簽章、未經 Apple 公證、無自動更新；僅建議在隔離環境參考，不應取代官方版本或現有實例。

[DMG（227 MB）](https://github.com/tomoya034/MaiBotOneKey/releases/download/rc6-public-archive/MaiBot-OneKey-macOS-RC6-Public-Archive-arm64.dmg) · [完整對應來源（63.4 MB）](https://github.com/tomoya034/MaiBotOneKey/releases/download/rc6-public-archive/MaiBot-OneKey-macOS-RC6-Public-Archive-Source.zip) · [第三方授權](https://github.com/tomoya034/MaiBotOneKey/releases/download/rc6-public-archive/RC6-Third-Party-Notices.zip) · [SHA-256](https://github.com/tomoya034/MaiBotOneKey/releases/download/rc6-public-archive/SHA256SUMS.txt)

公開歸檔版已在原 Apple Silicon Mac 重新驗證兩次隔離啟動與退出、PTY 輸入輸出及尺寸調整、子程序啟停、Python 套件載入與封裝簽章。未重跑完整歷史 QA。完整對應來源請使用上述專用 ZIP，而非 GitHub 自動產生的 Source code 封存。

## 開發成果

| 項目 | 內容 |
| --- | --- |
| macOS 移植 | Electron 桌面啟動器、外部實例管理、官方 Core／Dashboard 整合 |
| [MacSafeUpdate](docs/macsafeupdate.md) | 候選環境、健康檢查、交易記錄與更新失敗回復；不等同 App 自更新 |
| [配對回復](docs/paired-recovery.md) | Core、Dashboard 與資料快照的配對，以及回復資源保護 |
| [跨平台資料移轉](docs/cross-platform-transfer.md) | 沿用官方 ZIP 格式，隔離匯入新實例並驗證；Mac → Windows 未實機驗證 |

## 上游修補

五份 OneKey 補丁以官方 `main` 的 `24a4d83` 為基準，供獨立審閱，尚未提交或合入官方。

| 補丁 | 用途 | 查看 |
| --- | --- | --- |
| GitHub 發行附件 SHA-256 驗證 | 驗證下載內容與發行附件摘要 | [Branch](https://github.com/tomoya034/MaiBotOneKey/tree/contrib/v5-github-release-digest) · [Diff](https://github.com/tomoya034/MaiBotOneKey/compare/main...contrib/v5-github-release-digest) |
| 回復環境與快照引用保護 | 保留部署／交易引用的回復資源 | [Branch](https://github.com/tomoya034/MaiBotOneKey/tree/contrib/v5-recovery-references) · [Diff](https://github.com/tomoya034/MaiBotOneKey/compare/main...contrib/v5-recovery-references) |
| macOS NapCat 程序所有權 | 限制清理至受管程序 | [Branch](https://github.com/tomoya034/MaiBotOneKey/tree/contrib/v5-macos-napcat-ownership) · [Diff](https://github.com/tomoya034/MaiBotOneKey/compare/main...contrib/v5-macos-napcat-ownership) |
| Host 重複停止處理 | 安全重試受管 Host 停止 | [Branch](https://github.com/tomoya034/MaiBotOneKey/tree/contrib/v5-macos-host-stop) · [Diff](https://github.com/tomoya034/MaiBotOneKey/compare/main...contrib/v5-macos-host-stop) |
| macOS 退出階段診斷 | 記錄退出階段及耗時 | [Branch](https://github.com/tomoya034/MaiBotOneKey/tree/contrib/v5-macos-shutdown-diagnostics) · [Diff](https://github.com/tomoya034/MaiBotOneKey/compare/contrib/v5-macos-napcat-ownership...contrib/v5-macos-shutdown-diagnostics) |
 
退出診斷依賴 NapCat 所有權補丁，其差異連結以該分支為基準。另外兩份 MaiBot Core／Dashboard 修補已在本機整理，**未公開**。詳見 [補丁索引](docs/upstream-contributions.md)。

## 來源與文件

| 入口 | 說明 |
| --- | --- |
| [macos-legacy](https://github.com/tomoya034/MaiBotOneKey/tree/macos-legacy) | RC6 來源快照（固定歸檔） |
| [main](https://github.com/tomoya034/MaiBotOneKey/tree/main) | 保存的官方基準 |
| [archive](https://github.com/tomoya034/MaiBotOneKey/tree/archive) | 本頁及文件入口 |
| [來源與建置範圍](docs/source-scope.md) | 工具鏈、缺少的封裝輸入及可重現性限制 |
| [歷史驗證與限制](docs/verification.md) | 測試情境、結果及未驗證範圍 |

公開快照未包含歷史 Dashboard wheels、完整發行輸入或私人實例資料，不能直接重建原 RC6 DMG。不要將歷史實例直接交由官方版本接管；先備份並使用隔離副本。

## 測試與限制

以下是原始開發基準的歷史紀錄，**不是公開快照重新測試的結果**。

| 範圍 | 紀錄 |
| --- | --- |
| RC6 | Bun 663 通過、5 跳過、0 失敗；Python 72 通過；型別檢查與 Electron 建置 |
| V5 | OneKey 71、Core 11、Dashboard 9 項通過 |
| 本機情境 | Finder 安裝、隔離實例、首次部署、更新回復、官方 ZIP 匯出與新實例匯入 |

RC6 最終原生匯入為零訊息、零會話；歷史 Windows → Mac 驗證限於特定版本的合成資料。乾淨 Mac、登入自啟、正式簽章／公證、自更新、真實 QQ／模型服務與完整跨平台往返未充分驗證；偶發慢停根因尚未定位。

## 作者、AI 與授權

原專案及作者：[Mai-with-u/MaiBotOneKey](https://github.com/Mai-with-u/MaiBotOneKey) 與其貢獻者；移植由 HSUAN. 發起，OpenAI Codex 主導實作、測試設計及大部分驗證操作。未完成逐行人工審查；若日後提交 PR，須依目標專案規範重新審閱與驗證。

本修改來源沿用 [GPL-3.0-only](LICENSE)，保留原始作者、授權及免責告知。第三方內容依其各自授權：[第三方告知](resources/macos/THIRD_PARTY_NOTICES.md)。MaiBot 的使用與資料處理說明見 [官方使用須知](https://github.com/Mai-with-u/MaiBot/blob/main/EULA.md) 與 [隱私說明](https://github.com/Mai-with-u/MaiBot/blob/main/PRIVACY.md)。本庫為技術參考，不提供擔保或官方支援。
