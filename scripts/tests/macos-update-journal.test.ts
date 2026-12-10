import { expect, test } from "bun:test";
import { parseMaiBotDeployment } from "../../src/main/services/maibot-deployment-state";
import { macJournalSnapshotNames, parseMacUpdateJournal } from "../../src/main/services/macos-update-journal";
const id = "target-generation", root = "/TEST/owned-instance", instance = "TEST-instance";
const before = { schema: 1, mode: "pypi", generation: "old-generation", packageVersion: "1.3.19", sourceUrl: "https://pypi.org/simple", installedAt: 42, managerApi: 1 };
const one = { schema: 2, id, root, instanceId: instance, phase: "switching", before, present: ["config", "data", "plugins"] };
const bot = { id: "a".repeat(32), directory: ".", desiredState: "running" };
const capabilities={schema:1,kind:"host-bots-v1",hostApi:1,sdkVersion:"2.22.1",bots:[bot]};
const host = { ...one, schema: 3, dataFormat: "host-bots-v1", target: { coreVersion: "1.4.3", dashboardVersion: "1.10.3" }, workspaceBots: [bot] };
const parse = (value: unknown) => parseMacUpdateJournal(value, id, root, instance, 2);

test("old journals keep the complete three-tree range and API1 refuses a workspace journal even before any host directory exists", () => {
  expect(macJournalSnapshotNames(parseMacUpdateJournal(one, id, root, instance))).toEqual(["config", "data", "plugins"]);
  expect(() => parseMacUpdateJournal(host, id, root, instance)).toThrow("资料格式");
  expect(() => parseMacUpdateJournal({ ...one, before: { ...before, managerApi: 2 } }, id, root, instance)).toThrow();
});
test("workspace format fixes all five restore trees even when its snapshot predates host/bots and the live pointer is incomplete", () => {
  const journal = parse(host);
  expect(macJournalSnapshotNames(journal)).toEqual(["config", "data", "plugins", "host", "bots"]);
  expect(journal.present).toEqual(["config", "data", "plugins"]);
  for (const phase of ["preparing", "verified", "switching", "activating", "recovering", "recovered", "active", "failed"]) expect(parse({ ...host, phase }).phase).toBe(phase);
});
test("a later workspace snapshot must include the old Host and use a workspace-aware manager identity", () => {
  const old = { ...before, packageVersion: "1.4.2", managerApi: 2, workspace:capabilities };
  expect(() => parse({ ...host, before: old })).toThrow("完整");
  expect(parse({ ...host, before: old, present: [...one.present, "host", "bots"] }).before).toEqual(old);
  expect(() => parse({ ...host, before: { ...old, managerApi: 1 }, present: [...one.present, "host"] })).toThrow();
  expect(() => parse({ ...one, before: old, present: [...one.present, "host"] })).toThrow();
});
test("unknown/new data formats, swapped instance identities, repeated generations and duplicate snapshot names fail closed", () => {
  for (const mutation of [
    { schema: 4 }, { dataFormat: "future-workspace" }, { root: "/elsewhere" }, { instanceId: "other-instance" }, { id: "other-generation" },
    { target: { ...host.target, coreVersion: "1.5.0" } }, { target: { ...host.target, coreVersion: "1.4.3.dev1" } },
    { target: { ...host.target, dashboardVersion: "unknown" } }, { before: { ...before, generation: id } },
    { present: ["config", "data", "data", "plugins"] }, { present: ["config", "data", "plugins", "../outside"] },
    { present: ["config", "data"] }, { before: { ...before, packageVersion: "1.5.0" } },
  ]) expect(() => parse({ ...host, ...mutation })).toThrow();
});
test("verified journals require a durable relative roster; external paths and unfinished/duplicate Bots never become restore references", () => {
  expect(() => parse({ ...host, workspaceBots: undefined })).toThrow("Bot清单");
  expect(parse({ ...host, phase: "preparing", workspaceBots: undefined }).phase).toBe("preparing");
  for (const workspaceBots of [[], [bot, bot], [{ ...bot, id: "not-an-id" }], [{ ...bot, directory: "/NAS/other" }], [{ ...bot, directory: "../../other" }], [{ ...bot, directory: "bots/" + "b".repeat(32) }], [{ ...bot, desiredState: "starting" }]]) expect(() => parse({ ...host, workspaceBots })).toThrow();
  const nested = { id: "b".repeat(32), directory: "bots/" + "b".repeat(32), desiredState: "stopped" };
  expect((parse({ ...host, workspaceBots: [bot, nested] }) as typeof host).workspaceBots[1]).toEqual(nested);
});
test("a fresh workspace journal cannot relabel existing files as disposable initial-install data", () => {
  expect(() => parse({ ...host, before: undefined })).toThrow("不能覆写");
  expect(parse({ ...host, before: undefined, present: [] }).present).toEqual([]);
});
test("the explicit API1 parser refuses API2, and API2 requires attested workspace capabilities", () => {
  const old = { ...before, packageVersion: "1.4.2", managerApi: 2, workspace:capabilities };
  expect(() => parseMaiBotDeployment(old)).toThrow();
  expect(parseMaiBotDeployment(old, 2)).toEqual(old);
  expect(() => parseMaiBotDeployment({ ...old, managerApi: 3 }, 2)).toThrow();
  expect(()=>parseMaiBotDeployment({...old,workspace:undefined},2)).toThrow('能力');
});
