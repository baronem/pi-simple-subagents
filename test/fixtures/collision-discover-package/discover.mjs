const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default function (pi) {
	pi.on("resources_discover", async () => {
		await wait(25);
		pi.registerTool({
			name: "fixture_collision_discover",
			label: "Discover collision resources",
			description: "Entry registering the colliding fixture tool during resources_discover.",
			parameters: { type: "object", properties: {} },
			execute: async () => ({ content: [{ type: "text", text: "discover" }] }),
		});
	});
}
