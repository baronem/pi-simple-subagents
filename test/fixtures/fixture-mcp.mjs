// Minimal stdio MCP fixture server: one `ping` tool.
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
	const trimmed = line.trim();
	if (!trimmed) return;
	let message;
	try {
		message = JSON.parse(trimmed);
	} catch {
		return;
	}
	const send = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`);
	const { id, method, params } = message;
	if (id === undefined || id === null) return; // notification
	if (method === "initialize") {
		send({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: params?.protocolVersion ?? "2024-11-05",
				capabilities: { tools: {} },
				serverInfo: { name: "fixture", version: "1.0.0" },
			},
		});
	} else if (method === "tools/list") {
		send({
			jsonrpc: "2.0",
			id,
			result: {
				tools: [
					{
						name: "ping",
						description: "Returns pong fixture",
						inputSchema: { type: "object", properties: {} },
					},
				],
			},
		});
	} else if (method === "tools/call") {
		if (params?.name !== "ping") {
			send({
				jsonrpc: "2.0",
				id,
				result: { content: [{ type: "text", text: `unknown tool ${params?.name}` }], isError: true },
			});
			return;
		}
		send({
			jsonrpc: "2.0",
			id,
			result: { content: [{ type: "text", text: "pong fixture" }], isError: false },
		});
	} else if (method === "ping") {
		send({ jsonrpc: "2.0", id, result: {} });
	} else {
		send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
	}
});
