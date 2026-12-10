type ManagedShutdown = {
  cancelInstall(): void;
  finishResources(): Promise<unknown>;
  stopServices(): Promise<unknown>;
  log(message: string): void;
};

export async function runManagedShutdown({
  cancelInstall,
  finishResources,
  stopServices,
  log,
}: ManagedShutdown): Promise<void> {
  const started = Date.now();
  let phase = "cancel Core install";
  try {
    log(`quit phase: ${phase}`);
    cancelInstall();
    phase = "finish resource operations";
    log(`quit phase: ${phase}`);
    await finishResources();
    phase = "stop managed services";
    log(`quit phase: ${phase}`);
    await stopServices();
    log(`managed shutdown completed in ${Date.now() - started} ms`);
  } catch (error) {
    log(`quit phase failed: ${phase} after ${Date.now() - started} ms: ${String(error)}`);
  }
}
