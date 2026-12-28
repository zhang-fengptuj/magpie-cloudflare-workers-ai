import test from "node:test";
import assert from "node:assert/strict";
import { CloudflareWorkersAIPlugin as OfficialPlugin } from "../vendor/cloudflare-workers-ai/index.mjs";
import { CloudflareWorkersAIPlugin } from "../index.mjs";
import { EMBEDDING_MODEL, RERANK_MODEL } from "../src/models.mjs";
import { ACCOUNT_ID, CHAT_MODEL, catalog } from "./helpers.mjs";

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
