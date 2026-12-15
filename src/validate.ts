import { parseFilePolicy } from "./file-scope.ts";
import type { SubagentArgs } from "./tool-schema.ts";
import { ToolError, type ParsedToolInput, type StartJobInput } from "./types.ts";

function invalid(message: string): ToolError {
	return new ToolError("invalid_input", message);
}

function requiredString(value: string | undefined, field: string): string {
	const trimmed = value?.trim();
	if (!trimmed) throw invalid(`Missing or empty required field "${field}".`);
	return trimmed;
}

function parseJob(input: NonNullable<SubagentArgs["jobs"]>[number], index: number): StartJobInput {
	const path = `jobs[${index}]`;
	const { type, context } = input;
	const name = requiredString(input.name, `${path}.name`);
	const task = requiredString(input.task, `${path}.task`);
	try {
		const filePolicy = parseFilePolicy(input, type);
		return { name, task, type, context, ...(filePolicy && { filePolicy }) };
	} catch (error) {
		if (error instanceof ToolError && error.code === "invalid_input") throw invalid(`${path}: ${error.message}`);
		throw error;
	}
}

/** Action-specific validation and normalization after wire validation. */
export function parseToolInput({ action, jobs, jobId }: SubagentArgs): ParsedToolInput {
	if (action !== "start" && jobs !== undefined) throw invalid(`Field "jobs" is not allowed for action "${action}".`);
	if ((action === "start" || action === "status") && jobId !== undefined) {
		throw invalid(`Field "jobId" is not allowed for action "${action}".`);
	}
	switch (action) {
		case "start":
			if (!jobs) throw invalid('Missing required field "jobs".');
			return { action, jobs: jobs.map(parseJob) };
		case "status": return { action };
		case "result":
		case "cancel": return { action, jobId: requiredString(jobId, "jobId") };
	}
}
