# MaiBot OneKey macOS — 非官方移植成果归档

[繁體中文](README.md) · [简体中文](README.zh-CN.md) · [English](README.en.md)

**非官方开发成果留存｜Apple Silicon（arm64）｜GPL-3.0-only**

> 本项目是 [Mai-with-u/MaiBotOneKey](https://github.com/Mai-with-u/MaiBotOneKey) 的个人衍生移植，并非官方发布、背书或技术支持渠道。官方已有 macOS 版本，日常使用请前往 [官方 Releases](https://github.com/Mai-with-u/MaiBotOneKey/releases)。本仓库仅留存已有成果，目前暂无继续开发或维护计划。

## 背景与成果

在官方支持 macOS 前，我基于 OneKey 进行 Apple Silicon 移植，并探索安全更新、配对恢复和跨平台数据迁移。官方推出 Mac 版后，我暂无继续开发这个移植的计划，因此将当时完成的成果放在这里，有需要的人可以自行参考、研究或按许可使用。感谢原项目开发者与贡献者。

原内部测试版 RC6：`0.1.0-beta.6`（build `0.1.101`），产品修订 `87ec309`。公开修改快照 `6fe1cae`，归档日期 **2026-12-10**，不是原封装的逐位副本。

## 历史测试版本

RC6 是当时完成的内部测试版本，并非新的产品发布。[RC6 Public Archive（Pre-release）](https://github.com/tomoya034/MaiBotOneKey/releases/tag/rc6-public-archive) 已公开留存，仅清理私人构建路径、补齐许可告知及重新签名封装，未新增功能。此版本仅适用于 Apple Silicon（arm64），采用 ad-hoc 签名、未经 Apple 公证、无自动更新；仅建议在隔离环境参考，不应替代官方版本或现有实例。

[DMG（227 MB）](https://github.com/tomoya034/MaiBotOneKey/releases/download/rc6-public-archive/MaiBot-OneKey-macOS-RC6-Public-Archive-arm64.dmg) · [完整对应源码（63.4 MB）](https://github.com/tomoya034/MaiBotOneKey/releases/download/rc6-public-archive/MaiBot-OneKey-macOS-RC6-Public-Archive-Source.zip) · [第三方许可](https://github.com/tomoya034/MaiBotOneKey/releases/download/rc6-public-archive/RC6-Third-Party-Notices.zip) · [SHA-256](https://github.com/tomoya034/MaiBotOneKey/releases/download/rc6-public-archive/SHA256SUMS.txt)

公开归档版已在原 Apple Silicon Mac 重新验证两次隔离启动与退出、PTY 输入输出及尺寸调整、子进程启停、Python 包加载与封装签名。未重新运行完整历史 QA。完整对应源码请使用上述专用 ZIP，而非 GitHub 自动生成的 Source code 归档。

| 成果 | 说明 |
| --- | --- |
| macOS 移植 | Electron 桌面启动器、外部实例管理、官方 Core／Dashboard 集成 |
| [MacSafeUpdate](docs/macsafeupdate.md) | 候选环境、健康检查、事务记录与更新失败恢复；不等同 App 自更新 |
| [配对恢复](docs/paired-recovery.md) | Core、Dashboard、数据快照配对及恢复资源保护 |
| [跨平台数据迁移](docs/cross-platform-transfer.md) | 沿用官方 ZIP 格式、隔离导入新实例；Mac → Windows 尚未实机验证 |

## 上游补丁

以下五份 OneKey 补丁基于官方 `main` 的 `24a4d83`，尚未提交或合入官方。

| 补丁 | 用途 | 查看 |
| --- | --- | --- |
| GitHub 发布附件 SHA-256 校验 | 校验下载内容与发布附件摘要 | [Branch](https://github.com/tomoya034/MaiBotOneKey/tree/contrib/v5-github-release-digest) · [Diff](https://github.com/tomoya034/MaiBotOneKey/compare/main...contrib/v5-github-release-digest) |
| 恢复环境与快照引用保护 | 保留部署及事务引用的恢复资源 | [Branch](https://github.com/tomoya034/MaiBotOneKey/tree/contrib/v5-recovery-references) · [Diff](https://github.com/tomoya034/MaiBotOneKey/compare/main...contrib/v5-recovery-references) |
| macOS NapCat 进程所有权 | 限制清理至受管进程 | [Branch](https://github.com/tomoya034/MaiBotOneKey/tree/contrib/v5-macos-napcat-ownership) · [Diff](https://github.com/tomoya034/MaiBotOneKey/compare/main...contrib/v5-macos-napcat-ownership) |
| Host 重复停止 | 安全重试受管 Host 停止 | [Branch](https://github.com/tomoya034/MaiBotOneKey/tree/contrib/v5-macos-host-stop) · [Diff](https://github.com/tomoya034/MaiBotOneKey/compare/main...contrib/v5-macos-host-stop) |
| macOS 退出阶段诊断 | 记录退出阶段和耗时 | [Branch](https://github.com/tomoya034/MaiBotOneKey/tree/contrib/v5-macos-shutdown-diagnostics) · [Diff](https://github.com/tomoya034/MaiBotOneKey/compare/contrib/v5-macos-napcat-ownership...contrib/v5-macos-shutdown-diagnostics) |

退出诊断依赖 NapCat 所有权补丁。另外两份 MaiBot Core／Dashboard 补丁仅保留于本机，**未公开**。[补丁索引](docs/upstream-contributions.md)

## 源码与验证

- [macos-legacy](https://github.com/tomoya034/MaiBotOneKey/tree/macos-legacy)：RC6 固定源码快照。
- [main](https://github.com/tomoya034/MaiBotOneKey/tree/main)：保存的官方基准。
- [来源与构建范围](docs/source-scope.md) · [历史验证及限制](docs/verification.md)。

公开快照缺少历史 Dashboard wheels、部分封装输入及私人实例资料，不能直接重建原 RC6 DMG。请勿直接用官方版本接管历史工作区；先备份并使用隔离副本。

历史记录：RC6 Bun 663 通过、5 跳过、0 失败，Python 72 通过；V5 OneKey 71、Core 11、Dashboard 9 项通过。另有 Finder 安装、隔离实例、更新恢复与 ZIP 导入等本机记录。**公开快照未重新运行这些测试**。RC6 最终原生导入为零消息、零会话；历史 Windows → Mac 合成数据验证仅适用于对应版本。干净 Mac、登录自启、正式签名／公证、签名自更新、真实 QQ／模型服务及完整跨平台往返仍缺充分验证，偶发慢停根因未定位。

## 作者、AI 与许可

原项目及作者：[Mai-with-u/MaiBotOneKey](https://github.com/Mai-with-u/MaiBotOneKey) 与其贡献者。移植由 HSUAN. 发起，OpenAI Codex 主导实现、测试设计及大部分验证。未完成逐行人工审查；若后续提交 PR，须按目标项目规范重新核阅、验证。

修改源码沿用 [GPL-3.0-only](LICENSE)，保留原作者、许可及免责声明；[第三方告知](resources/macos/THIRD_PARTY_NOTICES.md)。MaiBot 的使用与数据处理说明见 [官方使用须知](https://github.com/Mai-with-u/MaiBot/blob/main/EULA.md) 和 [隐私说明](https://github.com/Mai-with-u/MaiBot/blob/main/PRIVACY.md)。本仓库仅供技术参考，不提供担保或官方支持。
