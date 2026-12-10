# MaiBot OneKey macOS — unofficial port archive

[繁體中文](README.md) · [简体中文](README.zh-CN.md) · [English](README.en.md)

**Unofficial development archive | Apple Silicon (arm64) | GPL-3.0-only**

> This personal derivative of [Mai-with-u/MaiBotOneKey](https://github.com/Mai-with-u/MaiBotOneKey) is not an official release, endorsement or support channel. Use the [official releases](https://github.com/Mai-with-u/MaiBotOneKey/releases) for everyday installation. This repository preserves past work; there are currently no plans for further development or maintenance.

## Background and results

This port started before official macOS support, exploring Apple Silicon integration, safe updates, paired recovery and cross-platform data transfer. After upstream shipped its Mac version, I decided to preserve the work here rather than continue the port. Anyone interested may review, study or reuse it under the applicable licenses. Thanks to the original developers and contributors.

Historical internal RC6: `0.1.0-beta.6` (build `0.1.101`), product revision `87ec309`. The curated modified source snapshot is `6fe1cae`, archived **2026-12-10**; it is not a bit-for-bit copy of the original distribution.

## Historical test build

RC6 is the internal test build completed during the port, not a new product launch. The [RC6 Public Archive (pre-release)](https://github.com/tomoya034/MaiBotOneKey/releases/tag/rc6-public-archive) preserves that work with private build paths removed, additional license notices, and renewed signing and packaging; no new functionality was added. Apple Silicon (arm64) only, ad-hoc signed, not Apple-notarized, and without automatic updates. Use an isolated environment for reference; it is not a replacement for official releases or existing instances.

[DMG (227 MB)](https://github.com/tomoya034/MaiBotOneKey/releases/download/rc6-public-archive/MaiBot-OneKey-macOS-RC6-Public-Archive-arm64.dmg) · [Corresponding source (63.4 MB)](https://github.com/tomoya034/MaiBotOneKey/releases/download/rc6-public-archive/MaiBot-OneKey-macOS-RC6-Public-Archive-Source.zip) · [Third-party notices](https://github.com/tomoya034/MaiBotOneKey/releases/download/rc6-public-archive/RC6-Third-Party-Notices.zip) · [SHA-256](https://github.com/tomoya034/MaiBotOneKey/releases/download/rc6-public-archive/SHA256SUMS.txt)

The public archive was checked on the original Apple Silicon Mac for two isolated launch/exit cycles, PTY I/O and resizing, subprocess lifecycle, Python package loading and package signature integrity. The full historical QA suite was not rerun. Use the dedicated corresponding-source ZIP above, not GitHub's automatically generated Source code archives.

| Area | Result |
| --- | --- |
| macOS port | Electron launcher, external instance management, integration with upstream Core and Dashboard |
| [MacSafeUpdate](docs/macsafeupdate.md) | Candidate environments, health checks, transaction journals and update recovery; separate from app self-updates |
| [Paired recovery](docs/paired-recovery.md) | Core, Dashboard and data snapshot pairing, with recovery reference protection |
| [Cross-platform transfer](docs/cross-platform-transfer.md) | Upstream ZIP format and isolated new-instance import; Mac-to-Windows native transfer remains unverified |

## Upstream patch candidates

Five OneKey patches are public, based on upstream `main` at `24a4d83`. None has been submitted or merged upstream.

| Patch | Purpose | Review |
| --- | --- | --- |
| GitHub release SHA-256 digest | Verify downloaded release assets | [Branch](https://github.com/tomoya034/MaiBotOneKey/tree/contrib/v5-github-release-digest) · [Diff](https://github.com/tomoya034/MaiBotOneKey/compare/main...contrib/v5-github-release-digest) |
| Recovery references | Preserve referenced environments and snapshots | [Branch](https://github.com/tomoya034/MaiBotOneKey/tree/contrib/v5-recovery-references) · [Diff](https://github.com/tomoya034/MaiBotOneKey/compare/main...contrib/v5-recovery-references) |
| macOS NapCat ownership | Restrict cleanup to owned processes | [Branch](https://github.com/tomoya034/MaiBotOneKey/tree/contrib/v5-macos-napcat-ownership) · [Diff](https://github.com/tomoya034/MaiBotOneKey/compare/main...contrib/v5-macos-napcat-ownership) |
| Repeated Host stop | Make managed Host stop retries safe | [Branch](https://github.com/tomoya034/MaiBotOneKey/tree/contrib/v5-macos-host-stop) · [Diff](https://github.com/tomoya034/MaiBotOneKey/compare/main...contrib/v5-macos-host-stop) |
| macOS shutdown diagnostics | Record shutdown phases and timings | [Branch](https://github.com/tomoya034/MaiBotOneKey/tree/contrib/v5-macos-shutdown-diagnostics) · [Diff](https://github.com/tomoya034/MaiBotOneKey/compare/contrib/v5-macos-napcat-ownership...contrib/v5-macos-shutdown-diagnostics) |

Shutdown diagnostics depends on the NapCat ownership patch. Two additional MaiBot Core/Dashboard patches remain local and are **not published**. See the [patch index](docs/upstream-contributions.md).

## Source and verification

- [macos-legacy](https://github.com/tomoya034/MaiBotOneKey/tree/macos-legacy): fixed RC6 source snapshot.
- [main](https://github.com/tomoya034/MaiBotOneKey/tree/main): preserved upstream baseline.
- [Source scope and build limitations](docs/source-scope.md) · [Historical verification](docs/verification.md).

Historical Dashboard wheels, some packaging inputs and private instance data are not included; the original RC6 DMG cannot be reproduced directly from this snapshot. Do not let the official launcher take over historical workspaces without backups and isolated compatibility testing.

Historical results: RC6 Bun 663 passed, 5 skipped, 0 failed; Python 72 passed. V5 OneKey 71, Core 11 and Dashboard 9 passed. Records also cover Finder installation, isolated instances, update recovery and ZIP import. **These tests were not rerun against the public snapshot.** The final native RC6 import had zero messages and sessions. Historical Windows-to-Mac synthetic-data tests apply only to their tested version pair. Clean-Mac deployment, login autostart, production signing/notarization, signed self-updates, real QQ/model-service messaging and full round-trip transfer remain incompletely verified. An intermittent slow shutdown remains unexplained.

## Attribution, AI and licensing

Original project: [Mai-with-u/MaiBotOneKey](https://github.com/Mai-with-u/MaiBotOneKey) and its contributors. HSUAN. initiated the port; OpenAI Codex led implementation, test design and most validation operations. Complete line-by-line human review has not been performed. Any future PR must follow the target project's review and verification requirements.

Modified source remains under [GPL-3.0-only](LICENSE), preserving upstream attribution, licensing and warranty notices. See [third-party notices](resources/macos/THIRD_PARTY_NOTICES.md). Upstream [EULA](https://github.com/Mai-with-u/MaiBot/blob/main/EULA.md) and [privacy notice](https://github.com/Mai-with-u/MaiBot/blob/main/PRIVACY.md) explain MaiBot usage and data handling. This archive is provided for technical reference, without warranty or official support.
