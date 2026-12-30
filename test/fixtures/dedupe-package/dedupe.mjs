import { appendFileSync } from "node:fs";

export default function (pi) {
	const marker = process.env.PSS_DEDUPE_MARKER;
	if (marker) appendFileSync(marker, "factory\n", "utf8");
	const tool = {
		name: "fixture_dedupe",
		label: "Dedupe fixture",
		description: "Registered twice by the same entry to exercise repeated (entry, name) pairs.",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "dedupe" }] }),
	};
	pi.registerTool(tool);
	pi.registerTool(tool);
}
