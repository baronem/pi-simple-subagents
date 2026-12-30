export default function (pi) {
	pi.registerTool({
		name: "fixture_collision_initial",
		label: "Initial collision second",
		description: "Second entry registering the colliding fixture tool.",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "second" }] }),
	});
}
