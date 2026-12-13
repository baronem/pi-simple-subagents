import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { WORKER_TYPES, isThinkingLevel, type ModelRef, type SelectedModel, type ThinkingLevel, type WorkerType } from "./types.ts";

export interface TypeModelSettings {
	model?: string;
	thinking?: ThinkingLevel;
}

export type SubagentSettings = Partial<Record<WorkerType, TypeModelSettings>>;

export function settingsFilePath(agentDir: string): string {
	return join(agentDir, "pi-simple-subagents", "settings.json");
}

function parseTypeSettings(value: unknown): TypeModelSettings | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	const out: TypeModelSettings = {};
	if (typeof record.model === "string" && record.model.trim() !== "") {
		out.model = record.model.trim();
	}
	if (isThinkingLevel(record.thinking)) {
		out.thinking = record.thinking;
	}
	return out;
}

/**
 * Load optional per-type model settings from
 * `<agent-dir>/pi-simple-subagents/settings.json`.
 * An absent file is fine ({}). Malformed JSON or a malformed top level also
 * yields {} plus an `error` note the caller may surface; invalid per-type
 * fields are dropped individually.
 */
export async function loadSubagentSettings(
	agentDir: string,
): Promise<{ settings: SubagentSettings; error?: string }> {
	let text: string;
	try {
		text = await readFile(settingsFilePath(agentDir), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { settings: {} };
		return { settings: {}, error: `Could not read pi-simple-subagents settings: ${String(error)}` };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { settings: {}, error: "pi-simple-subagents settings.json is not valid JSON; ignoring it." };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { settings: {}, error: "pi-simple-subagents settings.json must be a JSON object; ignoring it." };
	}
	const types = (parsed as Record<string, unknown>).types;
	const settings: SubagentSettings = {};
	if (types && typeof types === "object" && !Array.isArray(types)) {
		for (const type of WORKER_TYPES) {
			const parsedType = parseTypeSettings((types as Record<string, unknown>)[type]);
			if (parsedType) settings[type] = parsedType;
		}
	}
	return { settings };
}

/** Parse `provider/model-id`. The id may itself contain slashes. */
export function parseModelReference(text: string | undefined): ModelRef | undefined {
	if (!text) return undefined;
	const slash = text.indexOf("/");
	if (slash <= 0 || slash === text.length - 1) return undefined;
	const provider = text.slice(0, slash).trim();
	const id = text.slice(slash + 1).trim();
	if (!provider || !id || /\s/.test(provider)) return undefined;
	return { provider, id };
}

export interface ModelSelectionInput {
	configured?: TypeModelSettings;
	/** The primary's active model + thinking, captured at dispatch. */
	primary: SelectedModel | undefined;
	/** Whether (provider,id) names a model Pi knows in the primary. */
	modelExists: (provider: string, id: string) => boolean;
	/** Pi's normal default thinking level for a selection (never the copied session's). */
	defaultThinkingFor: (provider: string, id: string) => ThinkingLevel;
}

/**
 * The brief's selection table:
 * - no usable configured model (incl. thinking alone) -> primary model + thinking, configured thinking ignored
 * - configured model only -> configured model + Pi default thinking for that selection
 * - configured model + thinking -> both configured
 */
export type WorkerModelSource = "configured" | "primary";

export function selectWorkerModel(input: ModelSelectionInput): SelectedModel & { source: WorkerModelSource } {
	const ref = parseModelReference(input.configured?.model);
	if (ref && input.modelExists(ref.provider, ref.id)) {
		return {
			provider: ref.provider,
			id: ref.id,
			thinking: input.configured?.thinking ?? input.defaultThinkingFor(ref.provider, ref.id),
			source: "configured",
		};
	}
	if (input.primary) {
		return { ...input.primary, source: "primary" };
	}
	throw new Error("No usable model is configured and the primary session has no active model.");
}
