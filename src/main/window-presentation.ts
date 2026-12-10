type PresentableWindow = {
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
};
type MacApplication = { show(): void; focus(options: { steal: boolean }): void };

/** The renderer's static <title> must not replace a named native instance. */
export function preserveInstanceWindowTitle(window: {
  on(event: "page-title-updated", listener: (event: { preventDefault(): void }) => void): unknown;
}): void {
  window.on("page-title-updated", event => event.preventDefault());
}

/** Only called for a requested primary-window presentation, never on a timer.
 * A visible NSWindow is not sufficient to activate a relaunched macOS app.
 */
export function presentPrimaryWindow(window: PresentableWindow, macApplication?: MacApplication): void {
  macApplication?.show();
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  macApplication?.focus({ steal: true });
}
