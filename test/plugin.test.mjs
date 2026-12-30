import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { CloudflareWorkersAIPlugin as OfficialPlugin } from "../vendor/cloudflare-workers-ai/index.mjs";
import { CloudflareWorkersAIPlugin } from "../index.mjs";
import { EMBEDDING_MODEL, RERANK_MODEL } from "../src/models.mjs";
import { ACCOUNT_ID, CHAT_MODEL, catalog } from "./helpers.mjs";

test("Magpie lists the plugin under the same name as the Cloudflare provider", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const plugin = await CloudflareWorkersAIPlugin({}, { fetchImpl: async () => Response.json(catalog()) });
  const cfg = {};
  await plugin.config(cfg);
  assert.equal(pkg.magpie.name, "Cloudflare Workers AI");
  assert.equal(cfg.provider["cloudflare-workers-ai"].name, pkg.magpie.name);
});

test("registers retrieval models without changing the official chat configuration", async () => {
  const options = { accountId: ACCOUNT_ID, fetchImpl: async () => Response.json(catalog()) };
  const official = await OfficialPlugin({}, options);
  const custom = await CloudflareWorkersAIPlugin({}, options);
  const before = {}, after = {};
  await official.config(before);
  await custom.config(after);
  const models = after.provider["cloudflare-workers-ai"].models;
  assert.deepEqual(models[CHAT_MODEL], before.provider["cloudflare-workers-ai"].models[CHAT_MODEL]);
  for (const id of [EMBEDDING_MODEL, RERANK_MODEL]) {
    assert.ok(models[id]);
    assert.equal(models[id].tool_call, false);
    assert.equal(models[id].reasoning, false);
    assert.deepEqual(models[id].modalities.output, []);
  }
  assert.equal(custom.auth.maxConcurrency, official.auth.maxConcurrency);
  assert.deepEqual(custom.auth.methods.map(m => m.label), official.auth.methods.map(m => m.label));
});

test("the retrieval SDK request does not hit the official chat-only catalog guard", async () => {
  const calls = [];
  const plugin = await CloudflareWorkersAIPlugin({}, {
    accountId: ACCOUNT_ID,
    fetchImpl: async (url, init) => {
      if (String(url) === "https://models.dev/api.json") return Response.json(catalog());
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/chat/completions")) return Response.json({ ok: true });
      return Response.json({ object: "list", data: [{ object: "embedding", index: 0, embedding: Array(1024).fill(0.1) }] });
    },
  });
  await plugin.config({});
  const loader = await plugin.auth.loader(async () => ({ type: "api", key: "test-token", metadata: { accountId: ACCOUNT_ID } }));
  const completion = await loader.fetch(loader.baseURL + "/chat/completions", { method: "POST", body: JSON.stringify({ model: CHAT_MODEL, messages: [] }) });
  assert.equal(completion.status, 200);
  const embedding = await loader.fetch(loader.baseURL + "/embeddings", { method: "POST", body: JSON.stringify({ model: EMBEDDING_MODEL, input: "test" }) });
  assert.equal(embedding.status, 200);
  assert.equal(calls.length, 2);
});

test("Magpie chat probe routes BGE-M3 to embeddings for varied model-test prompts while ordinary unknown chat models remain rejected", async () => {
  const calls = [];
  const plugin = await CloudflareWorkersAIPlugin({}, {
    accountId: ACCOUNT_ID,
    fetchImpl: async (url, init) => {
      if (String(url) === "https://models.dev/api.json") return Response.json(catalog());
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/embeddings")) return Response.json({ object: "list", data: [{ object: "embedding", index: 0, embedding: Array(1024).fill(0.1) }] });
      return Response.json({ ok: true });
    },
  });
  const cfg = {};
  await plugin.config(cfg);
  const loader = await plugin.auth.loader(async () => ({ type: "api", key: "test-token", metadata: { accountId: ACCOUNT_ID } }));
  for (const content of ["hi", "Say hello in one short sentence."]) {
    const resp = await loader.fetch(loader.baseURL + "/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: EMBEDDING_MODEL, messages: [{ role: "user", content }], max_tokens: content === "hi" ? 16 : 8 }),
    });
    assert.equal(resp.status, 200);
    assert.equal((await resp.json()).object, "chat.completion");
  }
  assert.deepEqual(calls.map(call => [call.url, call.body]), [
    [loader.baseURL + "/embeddings", { model: EMBEDDING_MODEL, input: "hi" }],
    [loader.baseURL + "/embeddings", { model: EMBEDDING_MODEL, input: "Say hello in one short sentence." }],
  ]);
  await assert.rejects(
    loader.fetch(loader.baseURL + "/chat/completions", { method: "POST", body: JSON.stringify({ model: "@cf/unknown-chat-model", messages: [{ role: "user", content: "hi" }], max_tokens: 16 }) }),
    /absent from the last known Workers AI catalog/
  );
});

test("Magpie chat probe routes BGE reranker to rerank for varied model-test prompts", async () => {
  const calls = [];
  const plugin = await CloudflareWorkersAIPlugin({}, {
    accountId: ACCOUNT_ID,
    fetchImpl: async (url) => {
      if (String(url) === "https://models.dev/api.json") return Response.json(catalog());
      calls.push(String(url));
      if (String(url).endsWith("/run/" + RERANK_MODEL)) return Response.json({ success: true, result: { response: [{ id: 0, score: 0.9 }] } });
      return Response.json({ success: true, result: { response: [{ id: 0, score: 0.9 }] } });
    },
  });
  await plugin.config({});
  const loader = await plugin.auth.loader(async () => ({ type: "api", key: "test-token", metadata: { accountId: ACCOUNT_ID } }));
  for (const content of ["hi", "Say hello in one short sentence."]) {
    const response = await loader.fetch(loader.baseURL + "/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: RERANK_MODEL, messages: [{ role: "user", content }], max_tokens: content === "hi" ? 16 : 8 }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).object, "chat.completion");
  }
  assert.deepEqual(calls, [loader.baseURL.replace(/\/v1$/, "") + "/run/" + RERANK_MODEL, loader.baseURL.replace(/\/v1$/, "") + "/run/" + RERANK_MODEL]);
});

test("keeps both retrieval models in config during a models.dev outage", async () => {
  const plugin = await CloudflareWorkersAIPlugin({}, { fetchImpl: async () => new Response("unavailable", { status: 503 }) });
  const cfg = {};
  await plugin.config(cfg);
  assert.deepEqual(Object.keys(cfg.provider["cloudflare-workers-ai"].models).sort(), [EMBEDDING_MODEL, RERANK_MODEL].sort());
});

test("account model list retains official cached-model marker and retrieval models", async () => {
  let fail = false;
  const plugin = await CloudflareWorkersAIPlugin({}, {
    accountId: ACCOUNT_ID,
    discoveryTTLMs: 0,
    fetchImpl: async () => fail ? new Response("down", { status: 503 }) : Response.json(catalog()),
  });
  const auth = { type: "api", key: "test-cf-token", metadata: { accountId: ACCOUNT_ID } };
  const good = await plugin.provider.models({ models: {} }, { auth });
  fail = true;
  const kept = await plugin.provider.models({ models: {} }, { auth });
  assert.deepEqual(Object.keys(kept), Object.keys(good));
  assert.equal(kept[Symbol.for("magpie.fellBack")], true);
  assert.ok(kept[EMBEDDING_MODEL]);
  assert.ok(kept[RERANK_MODEL]);
});

test("main and OpenCode entry points expose the custom plugin", async () => {
  const entry = await import("../opencode.mjs");
  assert.equal(entry.CloudflareWorkersAIPlugin, CloudflareWorkersAIPlugin);
  const v2 = await import("../opencode2.mjs");
  assert.equal(v2.default.id, "magpie-cloudflare-workers-ai-retrieval");
  assert.equal(typeof v2.default.setup, "function");
});
