import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { loadCatalog, parseCatalog, settingsFilePath } from "../src/settings.ts";

const valid = { description: "Quick fixture", model: "fixture/model/id", thinking: "low" };
const find: Parameters<typeof parseCatalog>[1] = (provider, id) =>
 provider === "fixture" && id === "model/id" ? { reasoning: true, thinkingLevelMap: { high: null, xhigh: "xhigh" } } as never : undefined;

test("validates aliases individually against the exact model and thinking registry", () => {
 const warnings: string[] = [];
 const result = parseCatalog({ models: {
  quick: valid, missing: { ...valid, model: "bad/model" }, high: { ...valid, thinking: "high" },
  deep: { ...valid, thinking: "xhigh" }, bad: { ...valid, thinking: "banana" },
 }, capabilities: { web: { description: "Lookup", packages: ["git:missing"], tools: ["lookup"] } }, maxActiveWorkers: 5 }, find, (message) => warnings.push(message));
 assert.deepEqual([...result.models.keys()], ["quick", "deep"]);
 assert.equal(warnings.length, 3);
 assert.match(warnings[0]!, /unknown model "bad\/model"/);
 assert.match(warnings[1]!, /unsupported thinking level "high".*valid choices:.*low.*xhigh/);
 assert.equal(result.capabilities.get("web")?.description, "Lookup");
 assert.equal(result.longRunningReminderMinutes, 10);
 assert.equal(result.maxActiveWorkers, 5);
});

test("malformed or absent config cannot produce a registered catalog", async () => {
 for (const [raw, reason] of [
  [{}, /settings\.models/],
  [{ types: {} }, /settings\.types is not supported/],
  [{ models: { quick: { ...valid, thinking: 1 } } }, /settings\.models\.quick\.thinking/],
  [{ models: { quick: valid }, capabilities: { bad: { description: "Bad", packages: ["p"], tools: ["read"] } } }, /reserved or invalid/],
  [{ models: { quick: valid }, longRunningReminderMinutes: null }, /settings\.longRunningReminderMinutes/],
  [{ models: { absent: { ...valid, model: "not/a-model" } } }, /at least one valid worker model/],
 ] as const) {
  assert.throws(() => parseCatalog({ maxActiveWorkers: 5, ...raw }, find, () => undefined), reason);
 }
 await assert.rejects(loadCatalog("/nonexistent-fixture-agent", find, () => undefined), /ENOENT|no such file/);
});

test("maxActiveWorkers is required and must be a positive safe integer", () => {
 const base = { models: { quick: valid } };
 assert.throws(() => parseCatalog(base, find, () => undefined), /settings\.maxActiveWorkers is required/);
 for (const value of [1, 5, 20, Number.MAX_SAFE_INTEGER]) {
  assert.equal(parseCatalog({ ...base, maxActiveWorkers: value }, find, () => undefined).maxActiveWorkers, value);
 }
 for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "5", true, null, [], {}]) {
  assert.throws(() => parseCatalog({ ...base, maxActiveWorkers: value }, find, () => undefined), /settings\.maxActiveWorkers must be a positive integer/, `value: ${String(value)}`);
 }
});

test("loadCatalog errors name the settings problem without a misleading model hint", async () => {
 const agentDir = await mkdtemp(join(tmpdir(), "pss-settings-"));
 const path = settingsFilePath(agentDir);
 try {
  await mkdir(dirname(path), { recursive: true });
  const writeSettings = async (raw: unknown) => writeFile(path, JSON.stringify(raw));
  const rejectsWithoutModelHint = async (raw: unknown, reason: RegExp) => {
   await writeSettings(raw);
   await assert.rejects(loadCatalog(agentDir, find, () => undefined), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(error.message.startsWith(`${path}: `), error.message);
    assert.match(error.message, reason);
    assert.doesNotMatch(error.message, /\(a valid worker model is required\)/);
    return true;
   });
  };
  await rejectsWithoutModelHint({ models: { quick: valid } }, /settings\.maxActiveWorkers is required and must be a positive integer/);
  await rejectsWithoutModelHint({ models: { quick: valid }, maxActiveWorkers: 0 }, /settings\.maxActiveWorkers must be a positive integer/);
  await rejectsWithoutModelHint({ models: { quick: valid }, maxActiveWorkers: "5" }, /settings\.maxActiveWorkers must be a positive integer/);
  await rejectsWithoutModelHint(
   { models: { absent: { ...valid, model: "not/a-model" } }, maxActiveWorkers: 5 },
   /at least one valid worker model alias is required/,
  );
  const missingAgentDir = join(agentDir, "missing");
  await assert.rejects(loadCatalog(missingAgentDir, find, () => undefined), (error: unknown) => {
   assert.ok(error instanceof Error);
   assert.ok(error.message.startsWith(`${settingsFilePath(missingAgentDir)}: `), error.message);
   assert.match(error.message, /ENOENT|no such file/);
   assert.doesNotMatch(error.message, /\(a valid worker model is required\)/);
   return true;
  });
 } finally {
  await rm(agentDir, { recursive: true, force: true });
 }
});

test("capabilities validate loading policy, empty tool grants, and paths", () => {
 const models = { models: { quick: valid }, maxActiveWorkers: 5 };
 const parse = (capabilities: Record<string, unknown>) => parseCatalog({ ...models, capabilities }, find, () => undefined);
 const legacy = parse({ legacy: { description: "Legacy", packages: ["pkg"], tools: ["lookup"] } }).capabilities.get("legacy");
 assert.deepEqual(legacy, { description: "Legacy", packages: ["pkg"], tools: ["lookup"] });
 assert.equal(Object.hasOwn(legacy!, "loading"), false);
 assert.deepEqual(parse({ hooks: { description: "Hooks", packages: ["pkg"], tools: [] } }).capabilities.get("hooks"), {
  description: "Hooks", packages: ["pkg"], tools: [],
 });
 assert.equal(parse({ inherited: { description: "Hooks", packages: ["pkg"], tools: [], loading: "inherit" } }).capabilities.get("inherited")?.loading, "inherit");
 assert.equal(parse({ always: { description: "Always", packages: ["pkg"], tools: [], loading: "always" } }).capabilities.get("always")?.loading, "always");

 for (const loading of [null, "never", true, 1, []]) {
  assert.throws(() => parse({ bad: { description: "Bad", packages: ["pkg"], tools: [], loading } }), /settings\.capabilities\.bad\.loading/);
 }
 assert.throws(() => parse({ bad: { description: "Bad", packages: ["pkg"], tools: ["lookup"], loading: "inherit" } }), /settings\.capabilities\.bad\.loading.*inherit.*tools/i);
 assert.throws(() => parse({ bad: { description: "Bad", packages: ["pkg"], tools: [], loading: "inherit", extra: true } }), /settings\.capabilities\.bad\.extra/);
 assert.throws(() => parse({ bad: { description: "Bad", packages: [], tools: [] } }), /settings\.capabilities\.bad\.packages/);
 assert.throws(() => parse({ bad: { description: "Bad", packages: ["pkg"], tools: undefined } }), /settings\.capabilities\.bad\.tools/);
 for (const tool of ["read", "subagent", "bad,name", "bad*", "-bad", "+bad", ""]) {
  assert.throws(() => parse({ bad: { description: "Bad", packages: ["pkg"], tools: [tool] } }), /settings\.capabilities\.bad\.tools/);
 }
});
