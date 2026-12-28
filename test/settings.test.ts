import assert from "node:assert/strict";
import test from "node:test";
import { loadCatalog, parseCatalog } from "../src/settings.ts";

const valid = { description: "Quick fixture", model: "fixture/model/id", thinking: "low" };
const find: Parameters<typeof parseCatalog>[1] = (provider, id) =>
 provider === "fixture" && id === "model/id" ? { reasoning: true, thinkingLevelMap: { high: null, xhigh: "xhigh" } } as never : undefined;

test("validates aliases individually against the exact model and thinking registry", () => {
 const warnings: string[] = [];
 const result = parseCatalog({ models: {
  quick: valid, missing: { ...valid, model: "bad/model" }, high: { ...valid, thinking: "high" },
  deep: { ...valid, thinking: "xhigh" }, bad: { ...valid, thinking: "banana" },
 }, capabilities: { web: { description: "Lookup", packages: ["git:missing"], tools: ["lookup"] } } }, find, (message) => warnings.push(message));
 assert.deepEqual([...result.models.keys()], ["quick", "deep"]);
 assert.equal(warnings.length, 3);
 assert.match(warnings[0]!, /unknown model "bad\/model"/);
 assert.match(warnings[1]!, /unsupported thinking level "high".*valid choices:.*low.*xhigh/);
 assert.equal(result.capabilities.get("web")?.description, "Lookup");
 assert.equal(result.longRunningReminderMinutes, 10);
});

test("malformed or absent config cannot produce a registered catalog", async () => {
 for (const raw of [{}, { types: {} }, { models: { quick: { ...valid, thinking: 1 } } }, {
  models: { quick: valid }, capabilities: { bad: { description: "Bad", packages: ["p"], tools: ["read"] } },
 }, { models: { quick: valid }, longRunningReminderMinutes: null }, { models: { absent: { ...valid, model: "not/a-model" } } }]) {
  assert.throws(() => parseCatalog(raw, find, () => undefined));
 }
 await assert.rejects(loadCatalog("/nonexistent-fixture-agent", find, () => undefined), /valid worker model/);
});
