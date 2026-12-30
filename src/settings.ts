import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import { isThinkingLevel, BASELINE_TOOLS, type SelectedModel } from "./types.ts";

export type CapabilityLoading = "inherit" | "always";
export interface Capability {
 description: string;
 packages: readonly string[];
 tools: readonly string[];
 loading?: CapabilityLoading;
}
export interface Catalog {
 models: ReadonlyMap<string, SelectedModel & { description: string }>;
 capabilities: ReadonlyMap<string, Capability>;
 longRunningReminderMinutes: number;
 maxActiveWorkers: number;
}

export function settingsFilePath(agentDir: string): string {
 return join(agentDir, "pi-simple-subagents", "settings.json");
}

function object(value: unknown, path: string, keys?: string[]): Record<string, unknown> {
 if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object`);
 const record = value as Record<string, unknown>;
 for (const key of Object.keys(record)) if (keys && !keys.includes(key)) throw new Error(`${path}.${key} is not supported`);
 return record;
}
function string(value: unknown, path: string): string {
 if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new Error(`${path} must be a nonblank string`);
 return value.trim();
}
function list(value: unknown, path: string, allowEmpty: boolean): string[] {
 if (!Array.isArray(value) || (!allowEmpty && !value.length)) throw new Error(`${path} must be ${allowEmpty ? "an array" : "a nonempty array"}`);
 return value.map((v, i) => string(v, `${path}[${i}]`));
}

export function parseCatalog(raw: unknown, find: (provider: string, id: string) => Model<any> | undefined, warn: (message: string) => void): Catalog {
 const root = object(raw, "settings", ["models", "capabilities", "longRunningReminderMinutes", "maxActiveWorkers"]);
 const models = new Map<string, SelectedModel & { description: string }>();
 const capabilities = new Map<string, Capability>();
 const minutes = Object.hasOwn(root, "longRunningReminderMinutes") ? root.longRunningReminderMinutes : 10;
 if (typeof minutes !== "number" || !Number.isFinite(minutes * 60_000) || minutes < 0) throw new Error("settings.longRunningReminderMinutes must be a finite nonnegative interval");
 if (!Object.hasOwn(root, "maxActiveWorkers")) throw new Error("settings.maxActiveWorkers is required and must be a positive integer");
 const maxActiveWorkers = root.maxActiveWorkers;
 if (typeof maxActiveWorkers !== "number" || !Number.isSafeInteger(maxActiveWorkers) || maxActiveWorkers < 1) throw new Error("settings.maxActiveWorkers must be a positive integer");
 for (const [alias, value] of Object.entries(object(root.models, "settings.models"))) {
  const path = `settings.models.${alias}`;
  if (string(alias, path) !== alias) throw new Error(`${path}: alias has surrounding whitespace`);
  const entry = object(value, path, ["model", "description", "thinking"]);
  const description = string(entry.description, `${path}.description`);
  const ref = string(entry.model, `${path}.model`);
  const thinking = string(entry.thinking, `${path}.thinking`);
  const slash = ref.indexOf("/");
  const provider = ref.slice(0, slash), id = ref.slice(slash + 1);
  const model = slash > 0 && id ? find(provider, id) : undefined;
  if (!model) {
   warn(`${path}: omitting alias (unknown model ${JSON.stringify(ref)})`);
   continue;
  }
  const levels = getSupportedThinkingLevels(model);
  if (!isThinkingLevel(thinking) || !levels.includes(thinking)) {
   warn(`${path}: omitting alias (unsupported thinking level ${JSON.stringify(thinking)} for ${ref}; valid choices: ${levels.join(", ")})`);
   continue;
  }
  models.set(alias, { provider, id, thinking, description });
 }
 for (const [name, value] of Object.entries(object(root.capabilities === undefined ? {} : root.capabilities, "settings.capabilities"))) {
  const path = `settings.capabilities.${name}`;
  if (string(name, path) !== name) throw new Error(`${path}: name has surrounding whitespace`);
  const entry = object(value, path, ["description", "packages", "tools", "loading"]);
  const description = string(entry.description, `${path}.description`);
  const packages = list(entry.packages, `${path}.packages`, false);
  const tools = list(entry.tools, `${path}.tools`, true);
  for (const tool of tools) if ([...BASELINE_TOOLS, "subagent"].includes(tool) || /[*,\s]/.test(tool) || /^[+-]/.test(tool)) throw new Error(`${path}.tools: reserved or invalid exact tool name ${tool}`);
  let loading: CapabilityLoading | undefined;
  if (Object.hasOwn(entry, "loading")) {
   if (entry.loading !== "inherit" && entry.loading !== "always") throw new Error(`${path}.loading must be "inherit" or "always"`);
   loading = entry.loading;
   if (loading === "inherit" && tools.length) throw new Error(`${path}.loading "inherit" requires tools to be []`);
  }
  capabilities.set(name, { description, packages, tools, ...(loading ? { loading } : {}) });
 }
 if (!models.size) throw new Error("at least one valid worker model alias is required");
 return { models, capabilities, longRunningReminderMinutes: minutes, maxActiveWorkers };
}

export async function loadCatalog(agentDir: string, find: Parameters<typeof parseCatalog>[1], warn: Parameters<typeof parseCatalog>[2]): Promise<Catalog> {
 const path = settingsFilePath(agentDir);
 try { return parseCatalog(JSON.parse(await readFile(path, "utf8")), find, warn); }
 catch (error) { throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`); }
}
