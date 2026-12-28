export const PROVIDER_ID = "cloudflare-workers-ai";
export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const RERANK_MODEL = "@cf/baai/bge-reranker-base";
export const EMBEDDING_DIMENSIONS = 1024;

const definitions = [
  [EMBEDDING_MODEL, "BGE-M3 (Embedding)", 8192],
  [RERANK_MODEL, "BGE Reranker Base (Rerank)", 512],
];

export function configModels() {
  return Object.fromEntries(definitions.map(([id, name, context]) => [id, {
    name,
    limit: { context, output: 0 },
    reasoning: false,
    tool_call: false,
    temperature: false,
    attachment: false,
    modalities: { input: ["text"], output: [] },
    variants: {},
  }]));
}

export function providerModels(baseURL) {
  return Object.fromEntries(definitions.map(([id, name, context]) => [id, {
    id,
    name,
    providerID: PROVIDER_ID,
    api: { id, url: baseURL, npm: "@ai-sdk/openai-compatible" },
    limit: { context, output: 0 },
    capabilities: {
      temperature: false,
      reasoning: false,
      attachment: false,
      toolcall: false,
      input: { text: true },
      output: {},
      interleaved: false,
    },
    variants: {},
    status: "active",
  }]));
}
