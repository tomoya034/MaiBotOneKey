let activeTransition: ViewTransition | null = null;

/** Prepare outside the captured scene: slow IPC must never freeze the old page. */
export async function prepareStartupScene<T>(prepare: () => Promise<T>, commit: (value: T) => void, animate = true): Promise<void> {
  const value = await prepare();
  // An in-place candidate dialog can unmount while its installer emits progress.
  // Do not capture the whole running application as a startup transition.
  if (!animate) { commit(value); return; }
  await transitionStartupScene(async () => { commit(value); });
}

/** Animate a ready state change; keep asynchronous preparation outside this callback. */
export async function transitionStartupScene(update: () => Promise<void>): Promise<void> {
  if (!document.startViewTransition || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    await update();
    return;
  }
  // Consecutive startup stages should finish their shape change before the next.
  if (activeTransition) await activeTransition.finished.catch(() => undefined);
  const transition = document.startViewTransition(update);
  activeTransition = transition;
  // An interrupted animation must not turn a successful confirmation into an error.
  void transition.ready.catch(() => undefined);
  const release = () => { if (activeTransition === transition) activeTransition = null; };
  void transition.finished.then(release, release);
  await transition.updateCallbackDone;
}
