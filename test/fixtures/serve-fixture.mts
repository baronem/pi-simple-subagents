// Standalone fixture-provider server for the TUI smoke script.
// Usage: node --import tsx test/fixtures/serve-fixture.mts <port-file>
import { writeFile } from "node:fs/promises";
import { startFixtureProvider } from "./fixture-provider.mts";

const portFile = process.argv[2];
if (!portFile) throw new Error("usage: serve-fixture.mts <port-file>");
const provider = await startFixtureProvider();
await writeFile(portFile, String(provider.port), "utf8");
process.stdout.write(`fixture provider listening on ${provider.port}\n`);
const shutdown = async () => {
	await provider.close().catch(() => undefined);
	process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
