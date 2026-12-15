import { Type, type Static, type TLiteral } from "typebox";
import { Check, Errors } from "typebox/value";
import { MAX_ACTIVE_WORKERS } from "./presets.ts";
import { CONTEXT_MODES, WORKER_TYPES } from "./types.ts";

const PathList = Type.Array(Type.String({ minLength: 1 }), { minItems: 1 });
const Scope = Type.Union([
	Type.Object({ allowlist: PathList }, { additionalProperties: false }),
	Type.Object({ denylist: PathList }, { additionalProperties: false }),
]);

// Array.map erases tuple length, which TypeBox needs to infer a static union.
function literals<const Values extends readonly string[]>(values: Values) {
	return values.map((value) => Type.Literal(value)) as { -readonly [Index in keyof Values]: TLiteral<Values[Index]> };
}

const StartJobSchema = Type.Object({
	name: Type.String({ minLength: 1, description: "Short title shown in status and completion notices." }),
	task: Type.String({ minLength: 1, description: "Instructions for the worker." }),
	type: Type.Union(literals(WORKER_TYPES), {
		description: "scout: read, grep, find, and ls. research: scout tools plus websearch and webfetch. " +
			"edit: scout tools plus write and edit; no shell or web tools. full: read, Bash, write, edit, web tools, MCP, and codemode. " +
			"scout and research ignore valid write scopes. full rejects either scope.",
	}),
	context: Type.Union(literals(CONTEXT_MODES), {
		description: "fresh: no prior conversation (preferred). inherit: fork the conversation as it was before this call.",
	}),
	readScope: Type.Optional({ ...Scope, description: "Filters file reads and grep content, not names from find or ls." }),
	writeScope: Type.Optional({ ...Scope, description: "Restricts writes. Editing an existing file is subject to both scopes." }),
}, {
	additionalProperties: false,
	description: "Scope paths are absolute or relative to the worker's cwd. Patterns use picomatch; escape literal glob metacharacters. Omitting a scope imposes no restriction on that operation.",
});

// The schema defines the wire shape; parseToolInput enforces action-specific rules.
export const SubagentParams = Type.Object({
	action: Type.Union([Type.Literal("start"), Type.Literal("status"), Type.Literal("result"), Type.Literal("cancel")]),
	jobs: Type.Optional(Type.Array(StartJobSchema, { minItems: 1, maxItems: MAX_ACTIVE_WORKERS, description: 'Required for "start", even for one worker.' })),
	jobId: Type.Optional(Type.String({ minLength: 1, description: 'Required for "result" and "cancel". The job ID returned by "start".' })),
}, { additionalProperties: false });

export type SubagentArgs = Static<typeof SubagentParams>;

// Reject malformed restrictions before Pi can coerce or remove them.
export function prepareSubagentArguments(raw: unknown): SubagentArgs {
	if (!Check(SubagentParams, raw)) {
		const issue = Errors(SubagentParams, raw).at(0);
		throw new Error(`Invalid subagent arguments at ${issue?.instancePath || "/"}: ${issue?.message ?? "does not match the tool schema"}`);
	}
	return raw;
}
