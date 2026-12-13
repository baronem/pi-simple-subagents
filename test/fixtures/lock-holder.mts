// Holds the inbox flock (fd mode) until killed. Args: <lockPath> <readyPath>
import { open, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";

const [lockPath, readyPath] = [process.argv[2]!, process.argv[3]!];
const handle = await open(lockPath, "a", 0o600);
await new Promise<void>((resolve, reject) => {
	const child = spawn("flock", ["-x", "-w", "10", "3"], {
		stdio: ["ignore", "ignore", "inherit", handle.fd],
	});
	child.once("error", reject);
	child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`flock exited ${code}`))));
});
await writeFile(readyPath, "1", "utf8");
setInterval(() => undefined, 1000);
