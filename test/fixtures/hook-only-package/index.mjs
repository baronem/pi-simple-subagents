import { appendFile } from "node:fs/promises";

// Genuine hook-only extension: it registers no tools. The awaited session
// startup hook records that the worker actually loaded and ran this entry.
export default function (pi) {
	pi.on("session_start", async (_event, ctx) => {
		const marker = process.env.PSS_HOOK_ONLY_MARKER;
		if (!marker) return;
		// Workers are headless, but the effective theme must be initialized before
		// startup hooks can use ctx.ui.theme without throwing.
		ctx.ui.theme.fg("accent", "theme-ready");
		await appendFile(marker, `${process.env.PI_SIMPLE_SUBAGENTS_WORKER ? "worker" : "parent"}\n`, "utf8");
	});
}
