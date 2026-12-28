// Standalone fixture-provider server for the TUI smoke script.
// Usage: node --import tsx test/fixtures/serve-fixture.mts <port-file>
//
// Optional environment:
//   FIXTURE_SCENARIO     scenario name attached to errors
//   FIXTURE_ERROR_FILE   case-local JSON for the first fixture failure
//   FIXTURE_FAULT        optional one-shot wrong-start-result injection
import { rename, writeFile } from "node:fs/promises";
import { startFixtureProvider } from "./fixture-provider.mts";

const portFile = process.argv[2];
if (!portFile) throw new Error("usage: serve-fixture.mts <port-file>");
const provider = await startFixtureProvider();
const temp = `${portFile}.${process.pid}.tmp`;
await writeFile(temp, String(provider.port), "utf8");
await rename(temp, portFile);
process.stdout.write(`fixture provider listening on ${provider.port}\n`);
let shuttingDown = false;
const shutdown = async () => {
	if (shuttingDown) return;
	shuttingDown = true;
	await provider.close().catch(() => undefined);
	process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
