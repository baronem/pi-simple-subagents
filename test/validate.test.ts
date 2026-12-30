import assert from "node:assert/strict";
import test from "node:test";
import { createSubagentParams, prepareSubagentArguments } from "../src/tool-schema.ts";
import { parseToolInput } from "../src/validate.ts";

const job = { name: "Review", task: "Read a file", model: "quick", context: "fresh", access: { read: ["**", "!private/**"] } };
const start = (jobs: unknown[]) => ({ action: "start", jobs });
const defaultSchema = createSubagentParams(5);
const parse = (raw: unknown, schema = defaultSchema) => parseToolInput(prepareSubagentArguments(raw, schema));

test("strict wire requires independent context, access and model", () => {
 for (const invalid of [{ ...job, model: undefined }, { ...job, model: 3 }, { ...job, type: "scout" }, ...[null, undefined, {}, true, "all", [], { read: ["**", 2] }, { write: [] }].map((access) => ({ ...job, access }))]) {
  assert.throws(() => parse(start([job, invalid])), /\/jobs\/1/);
 }
 assert.deepEqual(parse(start([job, { ...job, access: "inherit" }, { ...job, access: { enable: ["web"] } }])), start([job, { ...job, access: "inherit" }, { ...job, access: { enable: ["web"] } }]));
});

test("configured schema caps start batches at 5 and 20", () => {
 const schema5 = createSubagentParams(5);
 const schema20 = createSubagentParams(20);
 const jobs = (count: number) => Array.from({ length: count }, () => job);
 assert.doesNotThrow(() => parse(start(jobs(5)), schema5));
 assert.throws(() => parse(start(jobs(6)), schema5), /Invalid subagent arguments at \/jobs/);
 assert.throws(() => prepareSubagentArguments(start(jobs(6)), schema5), /Invalid subagent arguments at \/jobs/);
 assert.doesNotThrow(() => parse(start(jobs(20)), schema20));
 assert.throws(() => parse(start(jobs(21)), schema20), /Invalid subagent arguments at \/jobs/);
});

test("globs and fields fail before admission", () => {
 for (const read of [["!a"], ["**", "!"], ["**", "[x"], ["**", "a\0b"]]) {
  assert.throws(() => parse(start([{ ...job, access: { read } }])), /jobs\[0\].*read/);
 }
 assert.throws(() => parse({ action: "status", jobId: "x" }), /not allowed/);
 assert.throws(() => parse({ action: "cancel" }), /jobId/);
 assert.throws(() => parse({ action: "start" }), /jobs/);
});

test("ambiguous wildcard segments fail admission for both scopes and allow/exclude patterns", () => {
 const ambiguous = ["!src/../secret*", "!src/./secret*", "!src//secret*", "src/../secret*", "src/./secret*", "src//secret*"];
 for (const pattern of ambiguous) {
  for (const field of ["read", "write"] as const) {
   assert.throws(() => parse(start([{ ...job, access: { [field]: ["**", pattern] } }])), /jobs\[0\].*wildcard/);
  }
 }
 const valid = ["!secret*", "!src/secret*", "!./src/secret*", "!../secret*", "../src/secret*"];
 for (const pattern of valid) {
  for (const field of ["read", "write"] as const) {
   assert.doesNotThrow(() => parse(start([{ ...job, access: { [field]: ["**", pattern] } }])));
  }
 }
 // Exact paths keep their existing normalization behavior.
 assert.doesNotThrow(() => parse(start([{ ...job, access: { read: ["src/../secret.txt", "src//secret.txt"] } }])));
});
