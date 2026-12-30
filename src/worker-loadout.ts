import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultPackageManager, SettingsManager, type ToolInfo } from "@earendil-works/pi-coding-agent";
import { BASELINE_TOOLS, type Access } from "./types.ts";
import type { Capability } from "./settings.ts";

function canonicalPath(path: string): string {
 return isAbsolute(path) ? realpathSync(path) : path;
}

export const BOOTSTRAP = canonicalPath(fileURLToPath(new URL("./worker-file-guard.ts", import.meta.url)));
export const VERIFIER = canonicalPath(fileURLToPath(new URL("./worker-verifier.ts", import.meta.url)));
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
 return canonicalPath(path);
}
function exactName(name: string): boolean {
 return !!name && !/[*,\s]/.test(name) && !/^[+-]/.test(name);
}

export async function resolveLoadout(
 access: Access,
 capabilities: readonly Capability[],
 context: Pick<WorkerCliSpec, "cwd" | "agentDir" | "projectTrusted">,
 inherited: readonly ToolSource[],
): Promise<Loadout> {
 const sources: Record<string, string[]> = Object.create(null);
 const missing: string[] = [];
 const ordered: string[] = [];
 const selected = new Set<string>();
 const addEntry = (path: string): string => {
  const entry = canonicalEntry(path);
  if (!selected.has(entry)) {
   selected.add(entry);
   ordered.push(entry);
  }
  return entry;
 };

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
    addEntry(entry);
    sources[name] = [entry];
   } catch { missing.push(name); }
  }
 } else {
  for (const name of BASELINE_TOOLS) sources[name] = [BOOTSTRAP];
 }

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
    for (const entry of matches) {
     const provider = addEntry(entry.path);
     providers.add(provider);
    }
   }
   // Inherited-access workers never gain capability tool grants, even when
   // loading an automatic capability resolves and runs its package entries.
   if (access === "inherit") continue;
   for (const name of capability.tools) {
    // If two selected capabilities require the same name, its actual provider must satisfy both.
    sources[name] = sources[name] ? sources[name].filter((entry) => providers.has(entry)) : [...providers];
    if (!sources[name].length) throw new Error(`Conflicting capability providers for tool ${name}.`);
   }
  }
 }

 const selectedEntries = ordered.filter((path) => path !== BOOTSTRAP && path !== VERIFIER);
 const entries = [BOOTSTRAP, ...selectedEntries, VERIFIER];
 return { access, entries, sources, missing };
}
