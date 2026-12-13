// Cross-process inbox writer for inbox.test.ts: puts N records, or polls for
// a record to appear and then marks it read.
import { InboxStore } from "../../src/inbox.ts";

const [file, mode, prefix, arg] = [process.argv[2]!, process.argv[3]!, process.argv[4]!, process.argv[5]!];
const store = new InboxStore(file);
const record = (name: string) => ({
	name,
	outcome: "completed" as const,
	finishedAt: "2026-12-13T18:03:20.000Z",
	read: false,
	message: `result for ${name}`,
});

if (mode === "put") {
	const count = Number(arg);
	for (let i = 0; i < count; i++) {
		await store.put(`${prefix}-${i}`, record(`${prefix}-${i}`));
		await new Promise((resolve) => setTimeout(resolve, 15));
	}
} else if (mode === "markread") {
	const deadline = Date.now() + 10000;
	for (;;) {
		const found = await store.markRead(prefix);
		if (found || Date.now() > deadline) break;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
} else {
	throw new Error(`unknown mode ${mode}`);
}
