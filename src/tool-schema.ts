import { Type, type Static } from "typebox";
import { Check, Errors } from "typebox/value";

const list = (description: string) => Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description });
const StartJobSchema = Type.Object({
 name: Type.String({ minLength: 1, description: "Short title shown in status and completion notices." }),
 task: Type.String({ minLength: 1, description: "Instructions for the worker." }),
 model: Type.String({ minLength: 1, description: "Required. Select a configured worker model by name. Do not pass a provider/model ID." }),
 context: Type.Union([Type.Literal("fresh"), Type.Literal("inherit")], {
  description: '"fresh" starts without parent conversation history. "inherit" forks the parent conversation from before this call. This does not change the worker’s tools or model.',
 }),
 access: Type.Union([Type.Literal("inherit"), Type.Object({
  read: Type.Optional(list("Path globs for read and grep. Omit to grant no file content access through these tools. find and ls can still show names and paths outside these globs. A per-search grep glob can only narrow the set of files searched.")),
  write: Type.Optional(list("Path globs for edit and write. Omit to grant no writes through these tools. An edit does not need a separate read grant.")),
  enable: Type.Optional(list("Names of user-configured capabilities to add to this job. A name can enable one tool or several. Use the available names shown in the tool guidance.")),
 }, { minProperties: 1, additionalProperties: false })], {
  description: 'Required. Supply a non-empty object with read, write, and/or enable, or "inherit". Inherited access uses the parent’s active tools that are available in the worker, except subagent, without job-level file globs. It does not inherit the conversation or model. File globs use Picomatch. Paths are relative to the worker’s working directory or absolute. Use package.json for one file or src/** for everything under src/. A leading ! excludes matches: ["src/**", "!src/generated/**"] allows src/ except src/generated/. Each supplied list needs at least one allow pattern. Exclusions win regardless of order. Escape glob characters that are part of a literal filename. Both the requested path and its resolved target must pass.',
 }),
}, { additionalProperties: false });

// The schema defines the wire shape; parseToolInput enforces action-specific rules.
export function createSubagentParams(maxActiveWorkers: number) {
	return Type.Object({
		action: Type.Union([Type.Literal("start"), Type.Literal("status"), Type.Literal("result"), Type.Literal("cancel")]),
		jobs: Type.Optional(Type.Array(StartJobSchema, { minItems: 1, maxItems: maxActiveWorkers, description: 'Required for "start", even for one worker.' })),
		jobId: Type.Optional(Type.String({ minLength: 1, description: 'Required for "result" and "cancel". The job ID returned by "start".' })),
	}, { additionalProperties: false });
}

export type SubagentArgs = Static<ReturnType<typeof createSubagentParams>>;

// Reject malformed restrictions before Pi can coerce or remove them.
export function prepareSubagentArguments(raw: unknown, schema: ReturnType<typeof createSubagentParams>): SubagentArgs {
	if (!Check(schema, raw)) {
		const issue = Errors(schema, raw).at(0);
		throw new Error(`Invalid subagent arguments at ${issue?.instancePath || "/"}: ${issue?.message ?? "does not match the tool schema"}`);
	}
	return raw as SubagentArgs;
}
