import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadSubagentSettings, parseModelReference, selectWorkerModel } from "../src/settings.ts";
import type { SelectedModel } from "../src/types.ts";

const primary: SelectedModel = { provider: "prim", id: "main-model", thinking: "high" };
const exists = (provider: string, id: string) => provider === "prim" && id === "main-model" || provider === "cfg" && id === "other" || provider === "openrouter" && id === "qwen/qwen3-coder";
const defaultThinking = () => "low" as const;

test("parseModelReference splits provider/id keeping slashes in the id", () => {
	assert.deepEqual(parseModelReference("openrouter/qwen/qwen3-coder"), {
		provider: "openrouter",
		id: "qwen/qwen3-coder",
	});
	assert.equal(parseModelReference("noslash"), undefined);
	assert.equal(parseModelReference("/id"), undefined);
	assert.equal(parseModelReference("prov/"), undefined);
});

test("no configured model -> primary model and thinking", () => {
	assert.deepEqual(
		selectWorkerModel({ primary, modelExists: exists, defaultThinkingFor: defaultThinking }),
		{ ...primary, source: "primary" },
	);
});

test("thinking alone is ignored in favour of the primary thinking", () => {
	assert.deepEqual(
		selectWorkerModel({
			configured: { thinking: "minimal" },
			primary,
			modelExists: exists,
			defaultThinkingFor: defaultThinking,
		}),
		{ ...primary, source: "primary" },
	);
});

test("unusable configured model falls back to the primary", () => {
	assert.deepEqual(
		selectWorkerModel({
			configured: { model: "nope/missing", thinking: "minimal" },
			primary,
			modelExists: exists,
			defaultThinkingFor: defaultThinking,
		}),
		{ ...primary, source: "primary" },
	);
});

test("model only -> configured model with Pi default thinking (not copied session thinking)", () => {
	assert.deepEqual(
		selectWorkerModel({
			configured: { model: "cfg/other" },
			primary,
			modelExists: exists,
			defaultThinkingFor: defaultThinking,
		}),
		{ provider: "cfg", id: "other", thinking: "low", source: "configured" },
	);
});

test("model + thinking -> both configured", () => {
	assert.deepEqual(
		selectWorkerModel({
			configured: { model: "cfg/other", thinking: "minimal" },
			primary,
			modelExists: exists,
			defaultThinkingFor: defaultThinking,
		}),
		{ provider: "cfg", id: "other", thinking: "minimal", source: "configured" },
	);
});

test("configured model equal to the primary's still follows the configured rule", () => {
	assert.deepEqual(
		selectWorkerModel({
			configured: { model: "prim/main-model" },
			primary,
			modelExists: exists,
			defaultThinkingFor: defaultThinking,
		}),
		{ provider: "prim", id: "main-model", thinking: "low", source: "configured" },
	);
});

test("throws when neither configured nor primary model is usable", () => {
	assert.throws(() =>
		selectWorkerModel({ primary: undefined, modelExists: exists, defaultThinkingFor: defaultThinking }),
	);
});

test("loadSubagentSettings: absent file, valid file, malformed file, invalid fields dropped", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "pss-settings-"));
	try {
		assert.deepEqual(await loadSubagentSettings(agentDir), { settings: {} });

		const dir = join(agentDir, "pi-simple-subagents");
		await mkdir(dir, { recursive: true });
		await writeFile(
			join(dir, "settings.json"),
			JSON.stringify({
				types: {
					scout: { model: "cfg/other", thinking: "low" },
					research: { thinking: "bogus" },
					edit: { model: 42 },
					bogus: { model: "cfg/other" },
				},
			}),
			"utf8",
		);
		const loaded = await loadSubagentSettings(agentDir);
		assert.deepEqual(loaded.settings.scout, { model: "cfg/other", thinking: "low" });
		assert.deepEqual(loaded.settings.research, {});
		assert.equal(loaded.settings.edit?.model, undefined);
		assert.equal(loaded.error, undefined);

		await writeFile(join(dir, "settings.json"), "{nope", "utf8");
		const malformed = await loadSubagentSettings(agentDir);
		assert.deepEqual(malformed.settings, {});
		assert.ok(malformed.error);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});
