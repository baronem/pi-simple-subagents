import { parseFilePolicy } from "./file-scope.ts";
import { isWorkerType } from "./presets.ts";
import { CONTEXT_MODES, ToolError, type ContextMode, type ParsedToolInput } from "./types.ts";

function invalid(message: string): ToolError {
	return new ToolError("invalid_input", message);
}

function requiredString(input: Record<string, unknown>, field: string): string {
	const value = input[field];
	if (typeof value !== "string" || value.trim() === "") {
		throw invalid(`Missing or empty required field "${field}".`);
	}
	return value;
}

const ALLOWED_FIELDS: Record<ParsedToolInput["action"], readonly string[]> = {
	start: ["action", "name", "task", "type", "context", "readScope", "writeScope"],
	status: ["action"],
	result: ["action", "jobId"],
	cancel: ["action", "jobId"],
};

/**
 * Validate a raw `subagent` tool call into one of the four request shapes.
 * Only the exact fields for the action are allowed; anything else is
 * `invalid_input`. This strict parser is the contract boundary: the
 * transport schema in index.ts stays loose (including unknown scope values) because
 * Pi's own schema-validation errors are not mapped into the coded
 * `{ code, message }` tool-error shape — the parser guarantees they are.
 */
export function parseToolInput(raw: unknown): ParsedToolInput {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw invalid("Tool input must be an object with an \"action\" field.");
	}
	const input = raw as Record<string, unknown>;
	const action = input.action;
	if (typeof action !== "string" || action.trim() === "") {
		throw invalid("Missing required field \"action\": one of \"start\", \"status\", \"result\", or \"cancel\".");
	}
	if (!Object.hasOwn(ALLOWED_FIELDS, action)) {
		throw invalid(
			`Unknown action ${JSON.stringify(action)}: expected "start", "status", "result", or "cancel".`,
		);
	}
	const allowed = ALLOWED_FIELDS[action as ParsedToolInput["action"]];
	for (const key of Object.keys(input)) {
		if (!allowed.includes(key)) {
			throw invalid(
				`Field "${key}" is not allowed for action "${action}". Allowed fields: ${allowed.join(", ")}.`,
			);
		}
	}
	switch (action) {
		case "start": {
			const name = requiredString(input, "name").trim();
			const task = requiredString(input, "task").trim();
			const typeRaw = requiredString(input, "type");
			if (!isWorkerType(typeRaw)) {
				throw invalid(
					`Field "type" must be one of "scout", "research", "edit", "full"; got ${JSON.stringify(typeRaw)}.`,
				);
			}
			const contextRaw = requiredString(input, "context");
			if (!(CONTEXT_MODES as readonly string[]).includes(contextRaw)) {
				throw invalid(
					`Field "context" must be "fresh" or "inherit"; got ${JSON.stringify(contextRaw)}.`,
				);
			}
			const filePolicy = parseFilePolicy(input, typeRaw);
			return { action: "start", name, task, type: typeRaw, context: contextRaw as ContextMode, ...(filePolicy && { filePolicy }) };
		}
		case "status":
			return { action: "status" };
		case "result":
			return { action: "result", jobId: requiredString(input, "jobId").trim() };
		case "cancel":
			return { action: "cancel", jobId: requiredString(input, "jobId").trim() };
		default:
			throw invalid(
				`Unknown action ${JSON.stringify(action)}: expected "start", "status", "result", or "cancel".`,
			);
	}
}
