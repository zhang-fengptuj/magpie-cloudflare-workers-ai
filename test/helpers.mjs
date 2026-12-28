import { CloudflareWorkersAIPlugin } from "../index.mjs";

export const ACCOUNT_ID = "a".repeat(32);
export const CHAT_MODEL = "@cf/meta/llama-3-8b-instruct";
export function catalog() {
  return { "cloudflare-workers-ai": { models: {
    [CHAT_MODEL]: { name: "Llama 3", limit: { context: 8192, output: 4096 }, tool_call: true, modalities: { input: ["text"], output: ["text"] } },
  } } };
}
export function cfResults(response = [{ id: 1, score: 0.9 }, { id: 0, score: 0.1 }], options) {
  return Response.json({ success: true, result: { response } }, options);
}
export function embeddings(count = 1, dimensions = 1024) {
  return { object: "list", model: "@cf/baai/bge-m3", data: Array.from({ length: count }, (_, index) => ({
    object: "embedding", index, embedding: Array(dimensions).fill(0.25),
  })) };
}
export async function createLoader(respond, options = {}) {
  const calls = [];
  const plugin = await CloudflareWorkersAIPlugin({}, {
    accountId: ACCOUNT_ID,
    ...options,
    fetchImpl: async (url, init) => {
      if (String(url) === "https://models.dev/api.json") return Response.json(catalog());
      calls.push({ url: String(url), init });
      return respond(url, init);
    },
  });
  const cfg = {};
  await plugin.config(cfg);
  const loader = await plugin.auth.loader(async () => ({ type: "api", key: "test-cf-token", metadata: { accountId: ACCOUNT_ID } }));
  return { loader, plugin, cfg, calls };
}
