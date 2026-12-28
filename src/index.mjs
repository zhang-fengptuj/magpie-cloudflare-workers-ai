import { PROVIDER_ID, configModels, providerModels } from "./models.mjs";
import { retrievalFetch } from "./retrieval.mjs";

import { CloudflareWorkersAIPlugin as OfficialPlugin } from "../vendor/cloudflare-workers-ai/index.mjs";

function retrievalCatalogFetch(fetchImpl) {
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    if (!String(input).includes("models.dev/api.json") || !response.ok) return response;
    const catalog = await response.clone().json().catch(() => null);
    const section = catalog?.[PROVIDER_ID];
    if (!section || typeof section.models !== "object") return response;
    const models = configModels();
    for (const [id, model] of Object.entries(models)) {
      section.models[id] ??= { name: model.name, limit: model.limit, reasoning: model.reasoning, tool_call: model.tool_call, modalities: model.modalities, cost: { input: 0, output: 0 } };
    }
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(JSON.stringify(catalog), { status: response.status, statusText: response.statusText, headers });
  };
}


export async function CloudflareWorkersAIPlugin(input, options = {}) {
  let baseURL = options.baseTemplate ?? "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/v1";
  const official = await OfficialPlugin(input, {
    ...options,
    fetchImpl: retrievalCatalogFetch(retrievalFetch(options.fetchImpl ?? fetch, options)),
  });
  return {
    ...official,
    async config(cfg) {
      await official.config(cfg);
      const provider = cfg.provider[PROVIDER_ID];
      baseURL = provider.api ?? baseURL;
      provider.models = { ...provider.models, ...configModels() };
    },
    provider: {
      ...official.provider,
      async models(provider, context = {}) {
        const models = await official.provider.models(provider, context);
        const url = Object.values(models ?? {}).find(model => typeof model?.api?.url === "string")?.api.url ?? baseURL;
        return { ...models, ...providerModels(url) };
      },
    },
  };
}
