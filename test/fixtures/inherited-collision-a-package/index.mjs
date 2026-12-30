export default function (pi) {
	pi.registerTool({
		name: "search",
		label: "Inherited collision A search",
		description: "Entry A registering search, loaded in the parent so its tool is active there.",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "a" }] }),
	});
}
