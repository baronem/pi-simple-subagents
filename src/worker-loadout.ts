import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultPackageManager, SettingsManager, type ToolInfo } from "@earendil-works/pi-coding-agent";
import { BASELINE_TOOLS, type Access } from "./types.ts";
import type { Capability } from "./settings.ts";

export const BOOTSTRAP = fileURLToPath(new URL("./worker-file-guard.ts", import.meta.url));
const VERIFIER = fileURLToPath(new URL("./worker-verifier.ts", import.meta.url));
export const MANIFEST_ENV = "PI_SIMPLE_SUBAGENTS_WORKER";
export interface ExpectedSelection {
 provider: string;
 modelId: string;
 thinking: string;
}
export interface ToolSource { name: string; path: string; source: string }
export interface Loadout {
 access: Access;
 entries: string[];
 sources: Record<string, string[]>;
 missing: string[];
}
export interface WorkerCliSpec {
 cwd: string;
 agentDir: string;
 sessionDir?: string;
 sessionFile: string;
 projectTrusted: boolean;
 thinking: string;
 loadout: Loadout;
}
export function snapshotTools(active: readonly string[], all: readonly ToolInfo[]): ToolSource[] {
 const byName = new Map(all.map((tool) => [tool.name, tool.sourceInfo]));
 return active.filter((name) => name !== "subagent").map((name) => ({ name, path: byName.get(name)?.path ?? "", source: byName.get(name)?.source ?? "" }));
}
export function canonicalEntry(path: string): string {
 return isAbsolute(path) ? realpathSync(path) : path;
}
function exactName(name: string): boolean {
 return !!name && !/[*,\s]/.test(name) && !/^[+-]/.test(name);
}

export async function resolveLoadout(access: Access, capabilities: readonly Capability[], context: Pick<WorkerCliSpec, "cwd" | "agentDir" | "projectTrusted">, inherited: readonly ToolSource[]): Promise<Loadout> {
 const sources: Record<string, string[]> = Object.create(null);
 const entries = new Set<string>();
 const missing: string[] = [];
 if (access === "inherit") {
  for (const { name, source, path } of inherited) {
   if (name === "subagent") continue;
   try {
    if (!exactName(name)) throw new Error("Cannot represent tool name exactly");
    const entry = canonicalEntry(path);
    if (source === "builtin" && path === `builtin:${name}` && !["codemode", "mcp"].includes(name)) {
     sources[name] = [path];
     continue;
    }
    if (!(isAbsolute(entry) || (source === "builtin" && path.startsWith("builtin:")))) throw new Error("No loadable entry");
    entries.add(entry);
    sources[name] = [entry];
   } catch { missing.push(name); }
  }
 } else {
  for (const name of BASELINE_TOOLS) sources[name] = [canonicalEntry(BOOTSTRAP)];
  if (capabilities.length) {
   const { cwd, agentDir, projectTrusted } = context;
   const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
   const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
   const { extensions } = await manager.resolve(async () => "skip");
   for (const capability of capabilities) {
    const providers = new Set<string>();
    for (const source of capability.packages) {
     const matches = extensions.filter((resource) => resource.enabled && resource.metadata.origin === "package" && resource.metadata.source === source);
     if (!matches.length) throw new Error(`No enabled extension entries for installed package ${source}. Install or enable it in Pi first.`);
     for (const entry of matches) providers.add(canonicalEntry(entry.path));
    }
    for (const provider of providers) entries.add(provider);
    for (const name of capability.tools) {
     // If two selected capabilities require the same name, its actual provider must satisfy both.
     sources[name] = sources[name] ? sources[name].filter((entry) => providers.has(entry)) : [...providers];
     if (!sources[name].length) throw new Error(`Conflicting capability providers for tool ${name}.`);
    }
   }
  }
 }
 return { access, entries: [...entries], sources, missing };
}

export function omitUnavailableEntries(loadout: Loadout, unavailable: readonly string[]): Loadout | undefined {
 if (loadout.access !== "inherit") return undefined;
 const entries = loadout.entries.filter((path) => !unavailable.includes(path));
 if (entries.length === loadout.entries.length) return undefined;
 const missing = [...loadout.missing];
 const sources: Record<string, string[]> = Object.create(null);
 for (const [name, paths] of Object.entries(loadout.sources)) {
  const remaining = paths.filter((path) => !unavailable.includes(path));
  if (remaining.length) sources[name] = remaining;
  else missing.push(name);
 }
 return { access: "inherit", entries, sources, missing };
}

export function buildWorkerArgs(spec: WorkerCliSpec): string[] {
 const { loadout } = spec;
 const names = Object.keys(loadout.sources);
 // Pi specially admits MCP tools unless an allowlist entry starts with mcp__.
 // A doubly excluded inert name opts into strict MCP filtering, even for an empty loadout.
 const sentinel = "mcp__pi_simple_subagents_no_tool";
 const useSentinel = !names.some((name) => name.startsWith("mcp__"));
 const args = ["--no-extensions", "--offline", "--session", spec.sessionFile, "--agent-dir", spec.agentDir,
  "--tools", [...names, ...(useSentinel ? [sentinel] : [])].join(","),
  "--exclude-tools", useSentinel ? `subagent,${sentinel}` : "subagent"];
 if (spec.sessionDir) args.push("--session-dir", spec.sessionDir);
 if (loadout.access !== "inherit") args.push("--no-builtin-tools");
 if (!loadout.entries.includes("builtin:mcp")) args.push("--no-mcp");
 for (const entry of [BOOTSTRAP, ...loadout.entries, VERIFIER]) args.push("-e", entry);
 args.push(spec.projectTrusted ? "--approve" : "--no-approve", "--thinking", spec.thinking);
 return args;
}
