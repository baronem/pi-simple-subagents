import assert from "node:assert/strict";
import test from "node:test";
import { buildWorkerArgs, resolveLoadout } from "../src/worker-loadout.ts";

test("inherited load plan represents an empty callable registry and does not use capability settings", async () => {
 const env = { cwd: process.cwd(), agentDir: "/absent", projectTrusted: false };
 const loadout = await resolveLoadout("inherit", [], env, [
  { name: "subagent", path: "/not-loadable.ts", source: "local" },
  { name: "inline", path: "<inline:fixture>", source: "inline" },
 ]);
 assert.deepEqual(Object.keys(loadout.sources), []);
 assert.deepEqual(loadout.missing, ["inline"]);
 const args = buildWorkerArgs({ ...env, thinking: "off", sessionFile: "/session", loadout });
 assert.ok(args.includes("--offline"));
 assert.ok(args.includes("--no-mcp"));
 assert.equal(args[args.indexOf("--tools") + 1], "mcp__pi_simple_subagents_no_tool");
 assert.ok(!args.includes("--no-builtin-tools"));
});
