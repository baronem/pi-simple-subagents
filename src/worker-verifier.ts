import { writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { canonicalEntry } from "./worker-loadout.ts";
import { readWorkerManifest } from "./worker-file-guard.ts";
import { parseAccess } from "./file-scope.ts";
import { BASELINE_TOOLS } from "./types.ts";

// Loaded last so selected resources_discover handlers register before verification.
export default function verifyWorker(pi: ExtensionAPI) {
 const config = readWorkerManifest();
 const policy = parseAccess(config.access);
 const expected = config.expected;
 const expectedRef = `${expected.provider}/${expected.modelId}`;
 const cwd = process.cwd();
 const desired = Object.keys(config.sources);
 const sourcePath = (path: string) => {
  try { return canonicalEntry(path); } catch { return undefined; }
 };
 const names = () => new Map(pi.getAllTools().map(({ name, sourceInfo, exposure }) => [name, { path: sourcePath(sourceInfo.path), exposure }]));
 const selectionMismatch = (ctx: ExtensionContext): string | undefined => {
  let registered: ReturnType<ExtensionContext["modelRegistry"]["find"]>;
  try { registered = ctx.modelRegistry.find(expected.provider, expected.modelId); } catch (error) {
   return `Could not verify configured worker model ${expectedRef} in the worker model registry: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (!registered || registered.provider !== expected.provider || registered.id !== expected.modelId) {
   const actual = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "no model";
   return `Configured worker model ${expectedRef} is not in the worker model registry (selected ${actual}).`;
  }
  const actual = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "no model";
  if (actual !== expectedRef) {
   return `Configured worker model is ${expectedRef}, but the selected model is ${actual}.`;
  }
  if (ctx.thinkingLevel !== expected.thinking) {
   return `Configured worker thinking level is ${expected.thinking}, but the selected thinking level is ${ctx.thinkingLevel ?? "unknown"} for ${expectedRef}.`;
  }
  return undefined;
 };
 const recordViolation = (message: string) => {
  try { writeFileSync(`${config.marker}.violation`, message, "utf8"); } catch { /* operator reports through the marker */ }
 };
 const failSelection = (ctx: ExtensionContext) => {
  const mismatch = selectionMismatch(ctx);
  if (!mismatch) return;
  recordViolation(mismatch);
  ctx.abort();
 };
 let accepted = new Set<string>();
 const refresh = () => {
  const available = names();
  return desired.filter((name) => {
   const tool = available.get(name);
   return tool?.path && tool.exposure !== "hidden" && config.sources[name]!.includes(tool.path);
  });
 };
 pi.on("resources_discover", async (_event, ctx) => {
  const record = { token: config.token, access: policy === "inherit" ? "inherit" : "explicit" };
  try {
   if (ctx.mode !== "rpc" || ctx.cwd !== cwd) throw new Error("Unexpected worker session context.");
   const selectionProblem = selectionMismatch(ctx);
   if (selectionProblem) throw new Error(selectionProblem);
   if (policy !== "inherit" && BASELINE_TOOLS.some((name) => !desired.includes(name))) throw new Error("Missing baseline guards in worker manifest.");
   const deadline = performance.now() + 2000;
   const registered = new Set(refresh());
   const pending = pi.getPendingNamespaces().filter(({ namespace }) =>
    desired.some((name) => !registered.has(name) && name.startsWith(`${namespace.name}__`)));
   if (pending.length) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
     await Promise.race([
      Promise.allSettled(pending.map(({ ready }) => ready)),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - performance.now())); }),
     ]);
    } finally { clearTimeout(timer); }
   }
   const directMcp = (name: string) => name.startsWith("mcp__") && config.sources[name]?.includes("builtin:mcp");
   // Direct MCP tools connect asynchronously too, but Pi advertises pending
   // namespaces only for indirect MCP exposure. Wait briefly for those names.
   while (performance.now() < deadline) {
    const available = new Set(refresh());
    if (!desired.some((name) => directMcp(name) && !available.has(name))) break;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
   }
   const intended = refresh();
   const missing = [...config.missing, ...desired.filter((name) => !intended.includes(name))];
   const extra = [...names().keys()].filter((name) => !desired.includes(name));
   if (extra.length) throw new Error(`Unexpected registered tools: ${extra.join(", ")}`);
   if (policy !== "inherit" && missing.length) throw new Error(`Required tools unavailable or supplied by the wrong provider: ${missing.join(", ")}`);
   pi.setActiveTools(intended);
   const active = pi.getActiveTools();
   if (active.some((name) => !intended.includes(name))) throw new Error("Unexpected active worker tool.");
   const inactive = intended.filter((name) => !active.includes(name));
   if (policy !== "inherit" && inactive.length) throw new Error(`Could not activate requested tools: ${inactive.join(", ")}`);
   accepted = new Set(active);
   missing.push(...inactive);
   await writeFile(config.marker, JSON.stringify({ ...record, active, missing }), { flag: "wx", mode: 0o600 });
  } catch (error) {
   await writeFile(config.marker, JSON.stringify({ ...record, error: String(error) }), { flag: "wx", mode: 0o600 });
  }
 });
 pi.on("before_agent_start", (_event, ctx) => {
  pi.setActiveTools([...accepted]);
  failSelection(ctx);
 });
 pi.on("before_provider_request", (_event, ctx) => {
  failSelection(ctx);
 });
 pi.on("tool_call", (event) => {
  const info = pi.getAllTools().find(({ name }) => name === event.toolName);
  if (!accepted.has(event.toolName) || !info || !config.sources[event.toolName]?.includes(sourcePath(info.sourceInfo.path) ?? "")) {
   return { block: true, reason: "Tool is not available for this worker." };
  }
 });
}
