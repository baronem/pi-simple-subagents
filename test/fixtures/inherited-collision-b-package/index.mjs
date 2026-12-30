export default function (pi) {
	pi.registerTool({
		name: "search",
		label: "Inherited collision B search",
		description: "Entry B registering search, enabled as a package but loaded only in the worker via its capability.",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "b" }] }),
	});
}
