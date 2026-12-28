export default function (pi) {
 pi.on("resources_discover", () => {
  pi.registerTool({ name: "fixture_other", label: "Other", description: "Second enabled entry", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "other" }] }) });
 });
}
