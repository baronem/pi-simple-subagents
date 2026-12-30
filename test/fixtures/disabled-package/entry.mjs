import { appendFileSync } from "node:fs";

export default function (pi) {
	const marker = process.env.PSS_DISABLED_MARKER;
	if (marker) appendFileSync(marker, "loaded\n", "utf8");
	pi.registerTool({
		name: "fixture_disabled",
		label: "Disabled fixture entry",
		description: "Must not be eligible when disabled by package filters.",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "disabled" }] }),
	});
}
