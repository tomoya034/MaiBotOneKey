import type { LegacyChooser } from "./macos-instance-bootstrap";

class LegacySelectionNeedsNativeUi extends Error {}

/** Configure Chromium storage synchronously before ready, without an early native dialog.
 * Legacy selection only registers the user's choice. A clean relaunch then applies
 * that profile before ready; the dialog process never opens a browser session/Core.
 */
export async function prepareMacRuntime<T>(hooks: {
  configure: (choose: LegacyChooser, configureBrowserPaths: boolean) => T;
  whenReady: () => Promise<unknown>;
  chooseLegacy: LegacyChooser;
  relaunch: () => void;
  exit: () => void;
}): Promise<T | null> {
  try {
    return hooks.configure(() => { throw new LegacySelectionNeedsNativeUi(); }, true);
  } catch (error) {
    if (!(error instanceof LegacySelectionNeedsNativeUi)) throw error;
  }
  await hooks.whenReady();
  hooks.configure(hooks.chooseLegacy, false);
  hooks.relaunch();
  hooks.exit();
  return null;
}
