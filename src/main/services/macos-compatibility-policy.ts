import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CompatibilityPolicyStatus, RuntimePaths } from "../../shared/contracts";
import { writeUpdateJson } from "./update-json";
import { MAC_UPDATE_API } from "./macos-update-capability";
import { officialWheel } from "./official-pypi-artifact";
import sanitizedWheels from "../../../resources/macos/dashboard/sanitized-wheels.json";
export { MAC_UPDATE_API } from "./macos-update-capability";

export type { CompatibilityPolicyStatus } from "../../shared/contracts";

const MAX_BYTES = 1024 * 1024;
const CLOCK_SKEW = 5 * 60 * 1000;
const MAX_AGE = 90 * 24 * 60 * 60 * 1000;
const stable = /^\d+\.\d+\.\d+$/u;
const sha256 = /^[a-f0-9]{64}$/u;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
export interface DashboardPatch { filename: string; sha256: string; version: string; commit: string }
export interface CompatibilityTarget {
  coreSha256: string;
  dashboard: string;
  dashboardSha256?: string;
  patchedDashboard?: string;
  from?: string[];
  pythonMinor?: string;
  channel?: "stable";
  replacesPrivatePatch?: { versions: string[]; evidenceUrl: string };
  runtimeLayout?: "host-bots-v1";
  sdkVersion?: string;
  /** Expected official SQLite schema; omitted by legacy data48 profiles. */
  dataSchema?: number;
  approval?: "isolated-test" | "general";
  testInstances?: Array<{ id: string; root: string }>;
  /** Bundled Host API1 / registry1 / data48 profile; candidate checks remain mandatory. */
  localCapabilities?: boolean;
}

type SanitizedDashboard = { inputVersion: string; inputSha256: string; version: string; filename: string; sha256: string };
const dashboardWheels: Readonly<Record<string, SanitizedDashboard>> = sanitizedWheels;

export function sanitizedDashboard(target: CompatibilityTarget): SanitizedDashboard | undefined {
  const wheel = dashboardWheels[target.dashboard];
  return wheel && (target.patchedDashboard
    ? wheel.version === target.patchedDashboard
    : wheel.inputVersion === target.dashboard && wheel.inputSha256 === target.dashboardSha256)
    ? wheel : undefined;
}

export function macDashboardVersion(target: CompatibilityTarget): string {
  return sanitizedDashboard(target)?.version ?? target.patchedDashboard ?? target.dashboard;
}

export interface CompatibilityPolicy {
  schema: 1 | 2;
  targets: Record<string, CompatibilityTarget>;
  patch: DashboardPatch;
  serial?: number;
  issuedAt?: string;
  expiresAt?: string;
  managerApi?: number;
  authority?: string;
}
interface TrustRoot {
  schema: 1;
  policyId: string;
  authority: string;
  threshold: number;
  keys: Record<string, string>;
  feed: string | null;
}
interface Envelope { payload: string; signatures: Array<{ keyId: string; signature: string }> }
interface Accepted { schema: 1; serial: number; digest: string; lastSeen: number; envelope: Envelope }
// All policy clients in the single-instance launcher share this store. A read
// advancing lastSeen must never overwrite a concurrently accepted newer serial.
const storeOperations = new Map<string, Promise<void>>();
async function withPolicyStore<T>(store: string, operation: () => Promise<T>): Promise<T> {
  const previous = storeOperations.get(store) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  storeOperations.set(store, current);
  await previous;
  try { return await operation(); }
  finally {
    release();
    if (storeOperations.get(store) === current) storeOperations.delete(store);
  }
}
function base64(value: string): Buffer {
  if (typeof value !== "string") throw new Error("政策签名编码无效");
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) throw new Error("政策签名编码无效");
  return bytes;
}
function assertSupportedDataLayout(version: string, policy: CompatibilityPolicy, target: CompatibilityTarget): void {
  if (target.dataSchema !== undefined && (!Number.isSafeInteger(target.dataSchema) || target.dataSchema < 1 || target.dataSchema > 1000000)) throw new Error("宿主相容组合资料版本无效");
  if (!/^1\.(3|4)\.\d+$/u.test(version)) {
    throw new Error(`Core ${version} 超出 macOS 更新管理器 API ${MAC_UPDATE_API} 支持的资料格式；请先更新 OneKey App 并完成宿主工作区迁移审查。`);
  }
  if (/^1\.4\./u.test(version) && ((policy.schema !== 2 && !target.localCapabilities) || policy.managerApi !== 2 || target.runtimeLayout !== "host-bots-v1" || !stable.test(target.sdkVersion ?? "") || !["isolated-test", "general"].includes(target.approval ?? ""))) throw new Error("宿主更新缺少管理器API、SDK及相容性审查范围");
  if (target.approval === "isolated-test" && (!Array.isArray(target.testInstances) || !target.testInstances.length || target.testInstances.some(x => !x || typeof x.id !== "string" || !x.id || typeof x.root !== "string" || !x.root.startsWith("/") || /[\u0000-\u001f]/u.test(x.root)))) throw new Error("隔离测试政策缺少明确的实例与资料位置");
}
function validatePolicy(p: CompatibilityPolicy, now: number): void {
  if (p.schema !== 2 || !Number.isSafeInteger(p.serial) || p.serial! < 1 || !Number.isInteger(p.managerApi) || p.managerApi! < 1 || p.managerApi! > MAC_UPDATE_API || typeof p.authority !== "string") throw new Error("政策版本或更新管理器 API 不相容");
  const issued = Date.parse(p.issuedAt ?? ""), expires = Date.parse(p.expiresAt ?? "");
  if (!Number.isFinite(issued) || !Number.isFinite(expires) || issued > now + CLOCK_SKEW || expires <= now || expires <= issued || expires - issued > MAX_AGE) throw new Error("相容性政策已过期、尚未生效或时效无效；保留当前环境");
  if (!p.targets || !Object.keys(p.targets).length || Object.keys(p.targets).length > 1000) throw new Error("政策目标清单无效");
  for (const [v, t] of Object.entries(p.targets)) {
    if (!stable.test(v) || t.channel !== "stable" || !sha256.test(t.coreSha256) || !stable.test(t.dashboard) || !sha256.test(t.dashboardSha256 ?? "") || t.pythonMinor !== "3.13" || !Array.isArray(t.from) || t.from.some(v => v !== "fresh" && !stable.test(v))) throw new Error(`政策 Core ${v} 的来源、版本或相容性要求无效`);
    assertSupportedDataLayout(v, p, t);
    if (t.patchedDashboard && (t.patchedDashboard !== p.patch?.version || t.dashboard !== "1.9.13")) throw new Error("Dashboard 私人补丁适用范围不符");
    if (t.replacesPrivatePatch) {
      const evidence = new URL(t.replacesPrivatePatch.evidenceUrl);
      if (t.patchedDashboard || t.dashboard === "1.9.13" || evidence.protocol !== "https:" || evidence.username || evidence.password || !t.replacesPrivatePatch.versions.length || t.replacesPrivatePatch.versions.some(v => !/^\d+\.\d+\.\d+\+onekey\.[a-z0-9.]+$/u.test(v))) throw new Error("上游替代私人补丁的审查证据无效");
    }
  }
  if (Object.values(p.targets).some(t => t.patchedDashboard)) {
    if (!p.patch || !/^maibot_dashboard-[a-zA-Z0-9.+-]+-py3-none-any\.whl$/u.test(p.patch.filename) || !sha256.test(p.patch.sha256) || !/^[a-f0-9]{40}$/u.test(p.patch.commit)) throw new Error("Dashboard 补丁来源无效");
  }
}

/** Check before stopping a healthy service as well as inside the transaction. */
export function assertMacUpdatePath(policy: CompatibilityPolicy, version: string, before?: { packageVersion: string; dashboardVersion?: string }, identity?: { activeInstanceId?: string; maibotRoot: string }): CompatibilityTarget {
  const target = policy.targets[version];
  if (!target) throw new Error(`Core ${version} 尚未完成 Python、数据库及 Dashboard 补丁相容性审查；保留现有可用版本。`);
  assertSupportedDataLayout(version, policy, target);
  if (["1.9.13+onekey.alpha42", "1.9.13+onekey.alpha5"].includes(target.patchedDashboard ?? "")) throw new Error("此旧版 Dashboard 安装资源已退役；保留现有可用环境");
  if(before&&!/^1\.(3|4)\.\d+$/u.test(before.packageVersion))throw new Error("原Core资料格式不受此管理器支持，未开始迁移");
  if (target.approval === "isolated-test" && !target.testInstances?.some(x => x.id === identity?.activeInstanceId && x.root === identity?.maibotRoot)) throw new Error("此政策仅核准指定本机TEST实例，禁止用于主要QA或一般使用者资料");
  if (before && policy.schema === 1 && !target.localCapabilities && !policy.targets[before.packageVersion]) throw new Error(`现有 Core ${before.packageVersion} 的迁移路径尚未审查`);
  if (before) {
    const old = before.packageVersion.split('.').map(Number), next = version.split('.').map(Number);
    const first = next.findIndex((n,i) => n !== old[i]);
    if (first >= 0 && next[first] < old[first]) throw new Error("禁止直接降级读取新版数据；请使用有资料快照的恢复上一环境");
    const previousDashboard = before.dashboardVersion;
    const credentialOnly = Object.values(dashboardWheels).some(wheel =>
      !wheel.inputVersion.includes("+") && wheel.version === previousDashboard);
    if (previousDashboard?.includes("+onekey.") && !credentialOnly && !target.patchedDashboard && ((policy.schema !== 2 && !target.localCapabilities) || !target.replacesPrivatePatch?.versions.includes(previousDashboard))) throw new Error("此官方 Dashboard 尚未提供等价修复审查证据，不能自动移除私人补丁");
  }
  if ((policy.schema === 2 || target.localCapabilities) && !target.from?.includes(before?.packageVersion ?? "fresh")) throw new Error("此版本迁移／跳版路径未经相容性审查，保留当前环境");
  return target;
}

/** Pinned private-Alpha authority, separate from PyPI's official package identity. No unsigned network fallback. */
export class MacCompatibilityPolicy {
  private readonly assets: string;
  private readonly store: string;
  private pending?: Promise<CompatibilityPolicyStatus>;
  private readonly identity: {activeInstanceId?:string;maibotRoot:string};
  constructor(paths: RuntimePaths, private readonly options: { now?: () => number; fetch?: typeof fetch } = {}) {
    this.assets = join(paths.runtimeRoot, "../macos-update");
    this.store = join(paths.instanceRegistryRoot ?? paths.userDataRoot ?? paths.maibotRoot, "compatibility-policy", "accepted.json");
    this.identity=paths;
  }
  private now() { return this.options.now?.() ?? Date.now(); }
  private async bundledHostPolicy(): Promise<CompatibilityPolicy | undefined> {
    const policy = JSON.parse(await readFile(join(this.assets, "compatibility.json"), "utf8")) as CompatibilityPolicy;
    const base = policy.targets["1.4.3"];
    if (!base?.localCapabilities) return;
    if (base.runtimeLayout !== "host-bots-v1" || base.sdkVersion !== "2.22.1" || base.dashboard !== "1.10.3") throw new Error("App 缺少已验证的 Host API1／registry1／data48 相容组合");
    return policy;
  }
  async reviewedForFreshInstall(): Promise<CompatibilityPolicy> {
    return await this.bundledHostPolicy() ?? (await this.load()).policy;
  }
  /** Normal official 1.4 patch updates need no private signing service. A new
   * family is blocked; API/registry/data48/SDK, terms, plugins and real boot are
   * checked in an isolated candidate before any live data is changed. The
   * reviewed Dashboard/SDK pair stays fixed; incompatible requirements fail.
   * Signed Alpha policies remain available for other explicit reviewed paths.
   */
  async resolve(version: string, before?: { packageVersion: string; dashboardVersion?: string }) {
    if (/^1\.4\.\d+$/u.test(version) && Number(version.split(".")[2]) >= 3) {
      const policy = await this.bundledHostPolicy();
      if (!policy) return this.load(); // Legacy clients may use an explicitly signed profile.
      // Preserve an explicitly reviewed release's own pair, supported paths and scope.
      // Only an unlisted, manually selected patch needs the generated candidate profile.
      if (!policy.targets[version]) {
        const base = policy.targets["1.4.3"];
        const target = { ...base, from: [...base.from!] };
        if (before && /^1\.4\.\d+$/u.test(before.packageVersion)) target.from.push(before.packageVersion);
        target.coreSha256 = (await officialWheel("maibot", version, undefined, this.options.fetch)).sha256;
        policy.targets = { ...policy.targets, [version]: target };
      }
      assertMacUpdatePath(policy, version, before, this.identity);
      return { policy, status: { source: "bundled" as const, authority: "官方 PyPI＋本机 Host 相容性检查；无需私人签署政策", serial: 0,
        versions: Object.keys(policy.targets), onlineConfigured: false, digest: digest(Buffer.from(JSON.stringify(policy))) } };
    }
    return this.load();
  }
  private async root(): Promise<TrustRoot> {
    const r = JSON.parse(await readFile(join(this.assets, "policy-trust.json"), "utf8")) as TrustRoot;
    if (r.schema !== 1 || !Number.isInteger(r.threshold) || r.threshold < 1 || r.threshold > Object.keys(r.keys ?? {}).length) throw new Error("相容性政策信任根无效");
    return r;
  }
  private async accepted(): Promise<Accepted | undefined> {
    if (!existsSync(this.store)) return;
    const s = JSON.parse(await readFile(this.store, "utf8")) as Accepted;
    if (s.schema !== 1 || !Number.isSafeInteger(s.serial) || s.serial < 1 || !sha256.test(s.digest) || !Number.isFinite(s.lastSeen) || this.now() < s.lastSeen - CLOCK_SKEW) throw new Error("政策防回退记录损坏或系统时间回退；已阻止更新");
    return s;
  }
  private async verified(envelope: Envelope): Promise<{ policy: CompatibilityPolicy; digest: string; root: TrustRoot }> {
    const bytes = base64(envelope.payload);
    if (bytes.length > MAX_BYTES || !Array.isArray(envelope.signatures)) throw new Error("政策大小或签名清单无效");
    const r = await this.root(); const keys = new Set<string>();
    for (const s of envelope.signatures) {
      if (!r.keys[s.keyId] || keys.has(s.keyId)) continue;
      const key = createPublicKey(r.keys[s.keyId]);
      if (key.asymmetricKeyType !== "ed25519") throw new Error("政策签名算法不受支持");
      if (verify(null, bytes, key, base64(s.signature))) keys.add(s.keyId);
    }
    if (keys.size < r.threshold) throw new Error("相容性政策签名无效，未使用下载内容");
    const p = JSON.parse(bytes.toString("utf8")) as CompatibilityPolicy & { policyId: string };
    if (p.policyId !== r.policyId || p.authority !== r.authority) throw new Error("政策发行者身分不符");
    validatePolicy(p, this.now());
    for(const target of Object.values(p.targets))if(target.approval==="isolated-test"&&!target.testInstances?.some(x=>x.id===this.identity.activeInstanceId&&x.root===this.identity.maibotRoot))throw new Error("隔离测试政策与目前实例／资料根不符，未接受或放行更新");
    return { policy: p, digest: digest(bytes), root: r };
  }
  async load(): Promise<{ policy: CompatibilityPolicy; status: CompatibilityPolicyStatus }> {
    return withPolicyStore(this.store, () => this.loadStored());
  }
  private async loadStored(): Promise<{ policy: CompatibilityPolicy; status: CompatibilityPolicyStatus }> {
    const accepted = await this.accepted();
    if (accepted) {
      const v = await this.verified(accepted.envelope);
      if (v.policy.serial !== accepted.serial || v.digest !== accepted.digest) throw new Error("政策快取与防回退记录不符");
      const observed = Math.max(this.now(), accepted.lastSeen);
      if (observed > accepted.lastSeen) await writeUpdateJson(this.store, { ...accepted, lastSeen: observed });
      return { policy: v.policy, status: this.status(v.policy, v.digest, v.root) };
    }
    const bytes = await readFile(join(this.assets, "compatibility.json"));
    const policy = JSON.parse(bytes.toString("utf8")) as CompatibilityPolicy;
    if (policy.schema !== 1) throw new Error("内置政策版本不符");
    return { policy, status: { source: "bundled", authority: "随 App 提供的 Alpha.5 已审查组合", serial: 0, versions: Object.keys(policy.targets), onlineConfigured: existsSync(join(this.assets, "policy-trust.json")) && (await this.root()).feed !== null, digest: digest(bytes) } };
  }
  private status(p: CompatibilityPolicy, hash: string, root: TrustRoot): CompatibilityPolicyStatus {
    return { source: "signed", authority: root.authority, serial: p.serial!, expiresAt: p.expiresAt, versions: Object.keys(p.targets), onlineConfigured: root.feed !== null, digest: hash };
  }
  async accept(bytes: Buffer): Promise<CompatibilityPolicyStatus> {
    return withPolicyStore(this.store, () => this.acceptStored(bytes));
  }
  private async acceptStored(bytes: Buffer): Promise<CompatibilityPolicyStatus> {
    if (bytes.length > MAX_BYTES) throw new Error("政策文件超过 1 MiB");
    const envelope = JSON.parse(bytes.toString("utf8")) as Envelope;
    const v = await this.verified(envelope); const old = await this.accepted();
    if (old && (v.policy.serial! < old.serial || (v.policy.serial === old.serial && v.digest !== old.digest))) throw new Error("政策版本回退或相同序号内容变更，已拒绝");
    await writeUpdateJson(this.store, { schema: 1, serial: v.policy.serial!, digest: v.digest, lastSeen: Math.max(this.now(), old?.lastSeen ?? 0), envelope } satisfies Accepted);
    return this.status(v.policy, v.digest, v.root);
  }
  async refresh(): Promise<CompatibilityPolicyStatus> {
    if (this.pending) return this.pending;
    this.pending = this.download().finally(() => { this.pending = undefined; });
    return this.pending;
  }
  private async download(): Promise<CompatibilityPolicyStatus> {
    const r = await this.root();
    if (!r.feed) throw new Error("私人 Alpha 尚未配置受信任的线上政策服务；可匯入已签署政策。现有环境保持可用。");
    const url = new URL(r.feed);
    if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error("政策来源必须是固定的 HTTPS URL");
    const response = await (this.options.fetch ?? fetch)(url, { redirect: "error", signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`政策下载失败：HTTP ${response.status}`);
    const chunks: Uint8Array[] = []; let size = 0;
    if (!response.body) throw new Error("政策下载内容为空");
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength; if (size > MAX_BYTES) throw new Error("政策下载超过 1 MiB"); chunks.push(chunk);
    }
    return this.accept(Buffer.concat(chunks));
  }
}
