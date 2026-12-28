export default function (pi) {
 for (const [name, exposure] of [["fixture_lookup", "direct"], ["fixture_unselected", "deferred"]]) {
  pi.registerTool({ name, label: name, description: name, exposure, parameters: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: JSON.stringify(pi.getAllTools().map((tool) => tool.name).sort()) }] }) });
 }
 if (!process.env.PI_SIMPLE_SUBAGENTS_WORKER) {
  const name = "fixture_primary_only";
  pi.registerTool({ name, label: name, description: name, parameters: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: name }] }) });
 }
}
