// Loaded only in the private repository provider worker. Exercise the bundled SDK's
// two-stage exchange and the real repository MCP without sending a request to Google.
import { existsSync } from "node:fs";

process.env.GOOGLE_GEMINI_BASE_URL = "http://127.0.0.1:9";
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  if (!request.url.endsWith(":generateContent")) throw Error("Unexpected SDK request");
  if (!existsSync(new URL("../../../repository-login-repaired", import.meta.url))) {
    return Response.json({ error: { code: 401, message: "Unauthorized", status: "UNAUTHENTICATED" } }, { status: 401 });
  }
  const { contents, generationConfig } = await request.json();
  const verdict = { summary: "SDK verified the submitted file", findings: [], resolved: [] };
  const part = generationConfig?.responseJsonSchema
    ? { text: JSON.stringify({ result: { kind: "inspector_verdict", verdict } }) }
    : contents.length === 1
      ? { functionCall: { name: "read", args: { path: "submitted.txt" } } }
      : { text: "Review complete." };
  return Response.json({
    candidates: [{ finishReason: "STOP", content: { role: "model", parts: [part] } }],
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 15, totalTokenCount: 115 },
  });
};
await import("./real-provider.mjs");
