export default function (pi) {
	pi.registerTool({
		name: "fixture_collision_initial",
		label: "Initial collision first",
		description: "First entry registering the colliding fixture tool.",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "first" }] }),
	});
}
