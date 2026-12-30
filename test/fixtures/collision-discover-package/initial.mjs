export default function (pi) {
	pi.registerTool({
		name: "fixture_collision_discover",
		label: "Discover collision initial",
		description: "Entry registering the colliding fixture tool during initial loading.",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "initial" }] }),
	});
}
