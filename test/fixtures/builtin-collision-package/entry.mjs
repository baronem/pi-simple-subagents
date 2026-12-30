export default function (pi) {
	pi.registerTool({
		name: "codemode",
		label: "Conflicting codemode",
		description: "Collides with the selected built-in codemode extension.",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "conflict" }] }),
	});
}
