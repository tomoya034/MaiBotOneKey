MaiBot OneKey macOS — third-party materials

This downstream retains MaiBotOneKey's GPL-3.0-only license. See the root LICENSE in this source archive.

The Mac desktop shell includes Electron 45.2.3 (MIT), its Chromium/Node.js components, node-pty 1.1.0 (MIT), React and the packages pinned in bun.lock. The Mac runtime is separately pinned in resources/macos/electron-runtime.json; the Windows upstream Electron dependency remains in bun.lock. License files and package metadata are retained as documented in the distribution. The historical RC6 package was found to lack the full Electron LICENSE and LICENSES.chromium.html notices; these were supplied for the public archive from the matching Electron 45.2.3 distribution.

Vite collects the renderer's bundled JavaScript dependency notices in app.asar at out/renderer/third-party-licenses.md. Separately packaged npm dependencies retain their own provided notices in app.asar under node_modules.

The fixed Python seed is CPython 3.13.18, distributed by Astral's python-build-standalone release 20261026. Python's LICENSE.txt and bundled package license directories are preserved under runtime/python. The seed additionally includes packaging 26.3 (Apache-2.0 OR BSD-2-Clause) and pip 26.2.2 with its bundled notices. The seed manifest records the fixed download hashes; the generated seed inventory records native library dependencies.

Pixelify Sans is licensed under the SIL Open Font License. The full license is retained in [src/renderer/src/assets/fonts/PixelifySans-OFL.txt](../../src/renderer/src/assets/fonts/PixelifySans-OFL.txt).

The portable macOS Git 2.56.1 runtime is built from the unmodified official release source. Its GPL-2.0 license and bundled sha1dc/reftable notices are retained under runtime/git/share/licenses/git. The complete original source is included as runtime/git/share/onekey-source/git-2.56.1.tar.xz; the matching OneKey source contains the build instructions in scripts/release/macos/prepare-git.ts. The source checksum and native inventory accompany the runtime. Git links only to macOS system libraries and does not require Command Line Tools on the user's Mac.

MaiBot Core and its Python dependencies were installed into an external instance. The historical App included digest-pinned MaiBot Dashboard builds, including a legacy build with downstream scrolling and workspace-transition changes. The Dashboard is licensed under GPL-3.0-only by the MaiBot contributors. This Git source snapshot contains no Dashboard wheels or optional QQ client payloads.

Sources:
- https://github.com/Mai-with-u/MaiBotOneKey/tree/3531438551192be01bc2d3136e2bb86de2eed721
- https://github.com/electron/electron/releases/tag/v45.2.3
- https://github.com/microsoft/node-pty/tree/1.1.0
- https://github.com/astral-sh/python-build-standalone/releases/tag/20261026
- https://pypi.org/project/packaging/26.3/
- https://www.kernel.org/pub/software/scm/git/git-2.56.1.tar.xz

The historical RC6 App used an ad-hoc signature without Developer ID or notarization.
macOS Alpha.3 node-pty 1.1.0 includes a source backport of the descriptor-ownership fixes from Microsoft/node-pty PRs #882 (af053f22eb805e2f1afe5ddafe0f5a10d5157bf5) and #931 (fd5f743281640f20af1fe045a810387e960b6ea5), with bounded low-fd cleanup for the all-stdio-closed/error case. node-pty and these changes retain their MIT license. The patch is in resources/macos/patches; only the Darwin arm64 payload is rebuilt. Build provenance is shipped in runtime/node-pty-native.json. This does not upgrade or patch the Windows native binary.

## RC6 Public Archive distribution

The [public archive](https://github.com/tomoya034/MaiBotOneKey/releases/tag/rc6-public-archive) preserves the historical test build with privacy cleanup, additional third-party notices and renewed packaging. For the binary distribution, use the dedicated [third-party notices ZIP](https://github.com/tomoya034/MaiBotOneKey/releases/download/rc6-public-archive/RC6-Third-Party-Notices.zip) and [corresponding source ZIP](https://github.com/tomoya034/MaiBotOneKey/releases/download/rc6-public-archive/MaiBot-OneKey-macOS-RC6-Public-Archive-Source.zip), which includes the four Dashboard source sets and build recipes, and the specified source, patches and build parameters for the bundled LGPL FFmpeg. The Git snapshot and GitHub-generated source archives are not substitutes for that corresponding-source attachment. See the [release notes](https://github.com/tomoya034/MaiBotOneKey/releases/tag/rc6-public-archive) for verification scope and remaining limitations.
