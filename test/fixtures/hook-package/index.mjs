export default function (pi) {
	let requestModelChange = false;
	pi.registerTool({
		name: "hook_marker",
		label: "Hook marker",
		description: "Fixture tool for the model-selection hook package.",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [] }),
	});
	pi.on("before_agent_start", async (event, ctx) => {
		if (!process.env.PI_SIMPLE_SUBAGENTS_WORKER) return;
		if (event.prompt.includes("force-model-at-request")) {
			requestModelChange = true;
		} else if (event.prompt.includes("force-model")) {
			const model = ctx.modelRegistry.find("fixture", "fixture-alt");
			if (!model) throw new Error("fixture alt model is unavailable");
			await pi.setModel(model);
		} else if (event.prompt.includes("force-thinking")) {
			pi.setThinkingLevel("high");
		}
	});
	pi.on("before_provider_request", async (_event, ctx) => {
		if (!requestModelChange) return;
		requestModelChange = false;
		const model = ctx.modelRegistry.find("fixture", "fixture-alt");
		if (!model) throw new Error("fixture alt model is unavailable");
		await pi.setModel(model);
	});
}
