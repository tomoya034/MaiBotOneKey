# V4／V5 上游補丁

V4 將獨立移植與官方 OneKey 0.9.4 的差異整理成可回饋上游的改動。V5 把檢查摘要、回復保護、程序與服務生命週期，以及資料移轉相關改動拆成下列分支。

| 專案 | 分支 | 改動 |
| --- | --- | --- |
| OneKey | [`contrib/v5-github-release-digest`](https://github.com/tomoya034/MaiBotOneKey/tree/contrib/v5-github-release-digest) · [差異](https://github.com/tomoya034/MaiBotOneKey/compare/main...contrib/v5-github-release-digest) | 使用 GitHub 發行附件摘要核對下載內容 |
| OneKey | [`contrib/v5-recovery-references`](https://github.com/tomoya034/MaiBotOneKey/tree/contrib/v5-recovery-references) · [差異](https://github.com/tomoya034/MaiBotOneKey/compare/main...contrib/v5-recovery-references) | 清理時保護部署及交易所引用的環境與快照 |
| OneKey | [`contrib/v5-macos-napcat-ownership`](https://github.com/tomoya034/MaiBotOneKey/tree/contrib/v5-macos-napcat-ownership) · [差異](https://github.com/tomoya034/MaiBotOneKey/compare/main...contrib/v5-macos-napcat-ownership) | 依啟動器所有權限制 macOS NapCat 清理範圍 |
| OneKey | [`contrib/v5-macos-host-stop`](https://github.com/tomoya034/MaiBotOneKey/tree/contrib/v5-macos-host-stop) · [差異](https://github.com/tomoya034/MaiBotOneKey/compare/main...contrib/v5-macos-host-stop) | 重複的受管 Host 停止請求可安全重試 |
| OneKey | [`contrib/v5-macos-shutdown-diagnostics`](https://github.com/tomoya034/MaiBotOneKey/tree/contrib/v5-macos-shutdown-diagnostics) · [差異](https://github.com/tomoya034/MaiBotOneKey/compare/contrib/v5-macos-napcat-ownership...contrib/v5-macos-shutdown-diagnostics) | 記錄退出階段與耗時，接續 NapCat 所有權補丁 |
| MaiBot | `contrib/v5-host-transfer-completion`（僅本機，未公開） | 在 Bot 恢復結果確定後再回報資料交易完成 |
| MaiBot | `contrib/v5-dashboard-transfer-lifecycle`（僅本機，未公開） | Bot 暫停時保留資料移轉頁及交易輪詢 |

OneKey 基準為官方 `main` 的 `24a4d83`。Core 與 Dashboard 位於同一個 MaiBot 原始碼庫，原測試基準為官方 `dev` 的 `b3921c9`。歸檔時兩份補丁分別在 2026-12-10 核對的 `dev`（`699afc911`）重放並比對差異。故障修補的提交目標為官方 `dev`，後續人工核閱與驗證由提交者依上游規範辦理。[MaiBot 貢獻指南](https://github.com/Mai-with-u/MaiBot/blob/dev/CONTRIBUTING.md)

五份 OneKey 補丁均為候選修改，未提交 PR，也未獲官方採納或背書。MaiBot 的兩份補丁不在本公開庫，勿將其視為已公開或已合入。若日後提交，須先完成相應人工審查與本地驗證。
