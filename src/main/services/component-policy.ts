/** Keep Windows' existing protocol workflow; the macOS alpha is Core-only. */
export function componentPolicy(platform: NodeJS.Platform = process.platform) {
  const coreOnly = platform === "darwin";
  return {
    coreOnly,
    requiresProtocol: !coreOnly,
    protocolSupport: coreOnly ? "unsupported" as const : "supported" as const,
    reason: coreOnly ? "macOS Alpha 暂不支持本地 QQ 协议端；MaiBot Core、WebUI 和试聊不需要 QQ。" : undefined,
  };
}

export class UnsupportedPlatformFeatureError extends Error {
  readonly code = "UNSUPPORTED_PLATFORM";
  constructor(feature: string, reason = "当前平台未实现此功能。") {
    super(`unsupported: ${feature}。${reason}`);
    this.name = "UnsupportedPlatformFeatureError";
  }
}

export function requireLocalProtocol(platform: NodeJS.Platform = process.platform): void {
  if (componentPolicy(platform).coreOnly) throw new UnsupportedPlatformFeatureError("本地 QQ 协议端", componentPolicy(platform).reason);
}
