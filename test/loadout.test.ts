import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { BASELINE_TOOLS } from "../src/types.ts";
import { BOOTSTRAP, VERIFIER, canonicalEntry, resolveLoadout } from "../src/worker-loadout.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixturePackage = join(here, "fixtures", "fixture-package");
const fixtureTools = canonicalEntry(join(fixturePackage, "tools.mjs"));
const fixtureOther = canonicalEntry(join(fixturePackage, "other.mjs"));

async function packageEnv(packages: unknown[]) {
 const root = await mkdtemp(join(tmpdir(), "pss-loadout-"));
 const cwd = join(root, "cwd");
 const agentDir = join(root, "agent");
 await mkdir(cwd, { recursive: true });
 await mkdir(agentDir, { recursive: true });
 await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages }));
 return { root, cwd, agentDir, projectTrusted: false };
}

test("inherited load plan keeps core builtins separate and orders guard, inherited entries, verifier", async () => {
 const env = { cwd: process.cwd(), agentDir: "/absent", projectTrusted: false };
 const loadout = await resolveLoadout("inherit", [], env, [
  { name: "subagent", path: "/not-loadable.ts", source: "local" },
  { name: "read", path: "builtin:read", source: "builtin" },
  { name: "inline", path: "<inline:fixture>", source: "inline" },
  { name: "fixture_lookup", path: fixtureTools, source: "local" },
  { name: "fixture_other", path: fixtureOther, source: "local" },
  { name: "fixture_alias", path: fixtureTools, source: "local" },
  { name: "codemode", path: "builtin:codemode", source: "builtin" },
  { name: "mcp__fixture__ping", path: "builtin:mcp", source: "builtin" },
  { name: "tool_search", path: "builtin:tool-search", source: "builtin" },
 ]);
 assert.deepEqual({ ...loadout.sources }, {
  read: ["builtin:read"],
  fixture_lookup: [fixtureTools],
  fixture_other: [fixtureOther],
  fixture_alias: [fixtureTools],
  codemode: ["builtin:codemode"],
  mcp__fixture__ping: ["builtin:mcp"],
  tool_search: ["builtin:tool-search"],
 });
 assert.deepEqual(loadout.missing, ["inline"]);
 assert.deepEqual(loadout.entries, [
  BOOTSTRAP,
  fixtureTools,
  fixtureOther,
  "builtin:codemode",
  "builtin:mcp",
  "builtin:tool-search",
  VERIFIER,
 ]);
 assert.equal(new Set(loadout.entries).size, loadout.entries.length);
});

test("explicit capabilities resolve enabled package entries even without tool grants", async () => {
 const env = await packageEnv([{ source: fixturePackage, extensions: ["tools.mjs", "other.mjs"] }]);
 try {
  const loadout = await resolveLoadout(
   { read: ["**"], enable: ["hooks", "lookups"] },
   [
    { description: "Hooks", packages: [fixturePackage], tools: [], loading: "always" },
    { description: "Lookups", packages: [fixturePackage], tools: ["fixture_lookup"] },
   ],
   env,
   [],
  );
  assert.deepEqual(loadout.entries, [BOOTSTRAP, fixtureTools, fixtureOther, VERIFIER]);
  assert.deepEqual(loadout.missing, []);
  assert.deepEqual(Object.keys(loadout.sources), [...BASELINE_TOOLS, "fixture_lookup"]);
  for (const name of BASELINE_TOOLS) assert.deepEqual(loadout.sources[name], [BOOTSTRAP]);
  assert.deepEqual(loadout.sources.fixture_lookup, [fixtureTools, fixtureOther]);
 } finally {
  await rm(env.root, { recursive: true, force: true });
 }
});

test("inherited access loads automatic capability entries without adding their tool grants", async () => {
 const env = await packageEnv([{ source: fixturePackage, extensions: ["tools.mjs", "other.mjs"] }]);
 try {
  const loadout = await resolveLoadout(
   "inherit",
   [{ description: "Always", packages: [fixturePackage], tools: ["fixture_lookup"], loading: "always" }],
   env,
   [
    { name: "read", path: "builtin:read", source: "builtin" },
    { name: "fixture_parent", path: fixtureOther, source: "local" },
   ],
  );
  assert.deepEqual(loadout.entries, [BOOTSTRAP, fixtureOther, fixtureTools, VERIFIER]);
  assert.deepEqual({ ...loadout.sources }, {
   read: ["builtin:read"],
   fixture_parent: [fixtureOther],
  });
  assert.deepEqual(loadout.missing, []);
 } finally {
  await rm(env.root, { recursive: true, force: true });
 }
});

test("a capability source with no enabled entries fails startup and names the source", async () => {
 const env = await packageEnv([{ source: fixturePackage, extensions: [] }]);
 try {
  await assert.rejects(
   resolveLoadout({ enable: ["hooks"] }, [{ description: "Hooks", packages: [fixturePackage], tools: [], loading: "always" }], env, []),
   new RegExp(`No enabled extension entries for installed package ${fixturePackage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
  );
 } finally {
  await rm(env.root, { recursive: true, force: true });
 }
});

test("capability tool grants require a provider common to every claiming capability", async () => {
 const root = await mkdtemp(join(tmpdir(), "pss-loadout-pkgs-"));
 const makePackage = async (name: string) => {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({ name, type: "module", pi: { extensions: ["./index.mjs"] } }));
  await writeFile(join(dir, "index.mjs"), "export default function () {}\n");
  return dir;
 };
 try {
  const first = await makePackage("first");
  const second = await makePackage("second");
  const env = await packageEnv([first, second]);
  try {
   const shared = await resolveLoadout(
    { enable: ["a", "b"] },
    [
     { description: "A", packages: [first], tools: ["shared"] },
     { description: "B", packages: [first], tools: ["shared"] },
    ],
    env,
    [],
   );
   assert.deepEqual(shared.sources.shared, [canonicalEntry(join(first, "index.mjs"))]);
   await assert.rejects(
    resolveLoadout(
     { enable: ["a", "b"] },
     [
      { description: "A", packages: [first], tools: ["shared"] },
      { description: "B", packages: [second], tools: ["shared"] },
     ],
     env,
     [],
    ),
    /Conflicting capability providers for tool shared\./,
   );
  } finally {
   await rm(env.root, { recursive: true, force: true });
  }
 } finally {
  await rm(root, { recursive: true, force: true });
 }
});
