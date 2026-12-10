type TerminalKey = Pick<KeyboardEvent, "type" | "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">;

export function shouldForwardTerminalData(data: string, replaying: boolean): boolean {
  return !(replaying && /^\x1b\[\??\d+;\d+R$/u.test(data));
}

export function shouldCopyTerminalKey(event: TerminalKey, platform: string | undefined, hasSelection: boolean): boolean {
  if (event.type !== "keydown" || event.altKey || event.key.toLowerCase() !== "c") return false;
  if (platform === "darwin") return event.metaKey && !event.ctrlKey;
  return event.ctrlKey && !event.metaKey && (event.shiftKey || hasSelection);
}

export function localTerminalLogPath(root: string | undefined, text: string): string | null {
  if (!root || !text.startsWith("logs/")) return null;
  const parts = text.split("/");
  if (parts.some(part => !part || part === "." || part === ".." || part.includes("\\") || /[\u0000-\u001f]/u.test(part))) return null;
  const separator = /^[a-z]:[\\/]/iu.test(root) || root.startsWith("\\\\") ? "\\" : "/";
  return root.replace(/[\\/]+$/u, "") + separator + parts.join(separator);
}
