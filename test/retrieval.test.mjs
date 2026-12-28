import test from "node:test";
import assert from "node:assert/strict";
import { EMBEDDING_MODEL, RERANK_MODEL } from "../src/models.mjs";
import { MAX_BODY_BYTES, MAX_DOCUMENTS } from "../src/retrieval.mjs";
import { ACCOUNT_ID, CHAT_MODEL, createLoader, cfResults, embeddings } from "./helpers.mjs";

const requestBody = { model: RERANK_MODEL, query: "DNS service", documents: ["Bananas are yellow.", "AdGuard filters DNS."] };
const post = (body, extra = {}) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), ...extra });

test("rerank uses the account run endpoint, bearer token, exact contexts and query string", async () => {
  const { loader, calls } = await createLoader(() => cfResults());
  const body = { ...requestBody, top_n: 1 };
  const resp = await loader.fetch(loader.baseURL + "/rerank/?trace=sample", post(body, { headers: {
    "content-type": "application/json", "cf-aig-metadata": "sample-metadata",
  } }));
  assert.equal(calls[0].url, "https://api.cloudflare.com/client/v4/accounts/" + ACCOUNT_ID + "/ai/run/" + RERANK_MODEL + "?trace=sample");
  assert.deepEqual(JSON.parse(calls[0].init.body), { query: body.query, contexts: body.documents.map(text => ({ text })), top_k: 1 });
  assert.equal(calls[0].init.headers.get("authorization"), "Bearer test-cf-token");
  assert.equal(calls[0].init.headers.get("cf-aig-metadata"), "sample-metadata");
  assert.deepEqual(await resp.json(), { results: [{ index: 1, relevance_score: 0.9 }] });
});

test("Request objects are converted and results are sorted with valid response headers", async () => {
  const { loader } = await createLoader(() => cfResults([{ id: 0, score: 0.1 }, { id: 1, score: 0.9 }], { headers: {
    "content-length": "999", "content-encoding": "gzip", "etag": "old-body", "cf-ray": "test-ray",
  } }));
  const resp = await loader.fetch(new Request(loader.baseURL + "/rerank", post(requestBody)), {});
  assert.deepEqual((await resp.json()).results.map(item => item.index), [1, 0]);
  for (const h of ["content-length", "content-encoding", "etag"]) assert.equal(resp.headers.get(h), null);
  assert.equal(resp.headers.get("content-type"), "application/json");
  assert.equal(resp.headers.get("cf-ray"), "test-ray");
  assert.equal(resp.headers.get("cache-control"), "no-store");
});

test("document objects and return_documents preserve original document text", async () => {
  const { loader, calls } = await createLoader(() => cfResults());
  const body = { ...requestBody, documents: [{ text: "Bananas are yellow." }, { text: "AdGuard filters DNS." }], return_documents: true };
  const resp = await loader.fetch(loader.baseURL + "/rerank", post(body));
  assert.equal(JSON.parse(calls[0].init.body).top_k, 2);
  assert.deepEqual((await resp.json()).results[0].document, { text: "AdGuard filters DNS." });
});

for (const [name, changes, status, code] of [
  ["blank query", { query: " " }, 422, "invalid_query"],
  ["empty documents", { documents: [] }, 422, "invalid_documents"],
  ["blank document", { documents: [" "] }, 422, "invalid_document"],
  ["non-text document", { documents: [42] }, 422, "invalid_document"],
  ["zero top_n", { top_n: 0 }, 422, "invalid_top_n"],
  ["fractional top_n", { top_n: 1.5 }, 422, "invalid_top_n"],
  ["too large top_n", { top_n: 3 }, 422, "invalid_top_n"],
  ["invalid return_documents", { return_documents: "yes" }, 422, "invalid_return_documents"],
  ["too many documents", { documents: Array(MAX_DOCUMENTS + 1).fill("text") }, 413, "too_many_documents"],
  ["oversized request", { query: "x".repeat(MAX_BODY_BYTES) }, 413, "request_too_large"],
]) test("rejects " + name + " before calling Cloudflare", async () => {
  const { loader, calls } = await createLoader(() => cfResults());
  const resp = await loader.fetch(loader.baseURL + "/rerank", post({ ...requestBody, ...changes }));
  assert.equal(resp.status, status);
  assert.equal((await resp.json()).error.code, code);
  assert.equal(calls.length, 0);
});

for (const [name, payload] of [
  ["missing result", { success: true }],
  ["empty results", { result: { response: [] } }],
  ["failed envelope", { success: false, result: { response: [{ id: 0, score: 0.5 }] } }],
  ["duplicate ids", { result: { response: [{ id: 0, score: 0.5 }, { id: 0, score: 0.2 }] } }],
  ["out of range id", { result: { response: [{ id: 2, score: 0.5 }] } }],
  ["non-numeric score", { result: { response: [{ id: 0, score: "0.5" }] } }],
]) test("returns 502 for an invalid rerank response: " + name, async () => {
  const { loader } = await createLoader(() => Response.json(payload));
  const resp = await loader.fetch(loader.baseURL + "/rerank", post(requestBody));
  assert.equal(resp.status, 502);
  assert.equal((await resp.json()).error.code, "invalid_rerank_response");
});

test("non-JSON rerank success is an upstream error", async () => {
  const { loader } = await createLoader(() => new Response("not JSON"));
  const resp = await loader.fetch(loader.baseURL + "/rerank", post(requestBody));
  assert.equal(resp.status, 502);
});

for (const status of [401, 403, 429, 500]) test("preserves upstream HTTP " + status + " for both retrieval endpoints", async () => {
  const { loader } = await createLoader(() => new Response("upstream failure", { status, headers: { "retry-after": "7" } }));
  for (const [path, body] of [["rerank", requestBody], ["embeddings", { model: EMBEDDING_MODEL, input: "text" }]]) {
    const resp = await loader.fetch(loader.baseURL + "/" + path, post(body));
    assert.equal(resp.status, status);
    assert.equal(await resp.text(), "upstream failure");
    assert.equal(resp.headers.get("retry-after"), "7");
  }
});

test("official daily-allocation cooldown still applies to rerank failures", async () => {
  const { loader } = await createLoader(() => Response.json({ errors: [{ code: 3036, message: "allocation spent" }] }, { status: 429 }));
  const resp = await loader.fetch(loader.baseURL + "/rerank", post(requestBody));
  assert.equal(resp.status, 429);
  assert.ok(Number(resp.headers.get("retry-after")) > 0);
  assert.equal((await resp.json()).errors[0].code, 3036);
});

test("rerank deadline returns 504 and aborts a stalled upstream request", async () => {
  let upstreamSignal;
  const { loader } = await createLoader((_, init) => {
    upstreamSignal = init.signal;
    return new Promise(() => {});
  }, { rerankTimeoutMs: 20 });
  const resp = await loader.fetch(loader.baseURL + "/rerank", post(requestBody));
  assert.equal(resp.status, 504);
  assert.equal((await resp.json()).error.code, "rerank_timeout");
  assert.equal(upstreamSignal.aborted, true);
});

test("caller cancellation reaches upstream and is not converted to a model failure", async () => {
  const caller = new AbortController();
  let started;
  const pending = new Promise(resolve => { started = resolve; });
  const { loader } = await createLoader((_, init) => new Promise((_, reject) => {
    init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    started();
  }));
  const response = loader.fetch(loader.baseURL + "/rerank", post(requestBody, { signal: caller.signal }));
  await pending;
  caller.abort(new DOMException("cancelled", "AbortError"));
  await assert.rejects(response, { name: "AbortError" });
});

for (const input of ["hello", ["hello", "world"]]) test("BGE-M3 retains OpenAI embedding response for " + (Array.isArray(input) ? "a batch" : "a string"), async () => {
  const payload = embeddings(Array.isArray(input) ? input.length : 1);
  const { loader, calls } = await createLoader(() => Response.json(payload));
  const body = { model: EMBEDDING_MODEL, input };
  const resp = await loader.fetch(loader.baseURL + "/embeddings", post(body));
  assert.deepEqual(await resp.json(), payload);
  assert.equal(calls[0].url, loader.baseURL + "/embeddings");
  assert.deepEqual(JSON.parse(calls[0].init.body), body);
});

test("BGE-M3 refuses incorrect vector dimensions, missing rows and duplicate indices", async () => {
  for (const payload of [embeddings(1, 768), embeddings(0), { ...embeddings(2), data: [embeddings(1).data[0], embeddings(1).data[0]] }]) {
    const { loader } = await createLoader(() => Response.json(payload));
    const resp = await loader.fetch(loader.baseURL + "/embeddings", post({ model: EMBEDDING_MODEL, input: payload.data.length === 2 ? ["a", "b"] : "a" }));
    assert.equal(resp.status, 502);
    assert.equal((await resp.json()).error.code, "invalid_embedding_response");
  }
});

test("BGE-M3 rejects empty input and unsupported embedding encodings", async () => {
  for (const body of [{ model: EMBEDDING_MODEL, input: [] }, { model: EMBEDDING_MODEL, input: " " }, { model: EMBEDDING_MODEL, input: "text", encoding_format: "int8" }]) {
    const { loader, calls } = await createLoader(() => Response.json(embeddings()));
    const resp = await loader.fetch(loader.baseURL + "/embeddings", post(body));
    assert.equal(resp.status, 422);
    assert.equal(calls.length, 0);
  }
});

test("BGE-M3 converts valid Float32 embeddings to OpenAI base64 format", async () => {
  const vector = [0.25, -1.5, 2.125, 0, 1000, ...Array(1019).fill(0.5)];
  const vectors = [vector];
  const payload = { object: "list", model: EMBEDDING_MODEL, data: [{ object: "embedding", index: 0, embedding: vectors[0] }] };
  const { loader, calls } = await createLoader(() => Response.json(payload));
  const response = await loader.fetch(loader.baseURL + "/embeddings", post({ model: EMBEDDING_MODEL, input: "test", encoding_format: "base64" }));
  assert.equal(response.status, 200);
  assert.equal(calls[0].url, loader.baseURL + "/embeddings");
  assert.deepEqual(JSON.parse(calls[0].init.body), { model: EMBEDDING_MODEL, input: "test" });
  const result = await response.json();
  assert.equal(result.data[0].embedding, Buffer.from(new Float32Array(vectors[0]).buffer).toString("base64"));
  assert.equal(result.object, "list");
});

test("other models, custom bases and malformed JSON retain official forwarding", async () => {
  const { loader, calls } = await createLoader(() => new Response("unchanged"));
  for (const [path, body] of [["chat/completions", { model: CHAT_MODEL, messages: [] }], ["rerank", { ...requestBody, model: "@cf/other" }], ["embeddings", { model: "@cf/other", input: "x".repeat(MAX_BODY_BYTES + 1) }], ["audio/speech", { model: "@cf/other" }]]) {
    const resp = await loader.fetch(loader.baseURL + "/" + path, post(body));
    assert.equal(await resp.text(), "unchanged");
    assert.equal(calls.at(-1).url, loader.baseURL + "/" + path);
    assert.deepEqual(JSON.parse(calls.at(-1).init.body), body);
  }
  await loader.fetch(loader.baseURL + "/rerank", { method: "POST", body: "not JSON" });
  assert.equal(calls.at(-1).init.body, "not JSON");
  const custom = await createLoader(() => new Response("unchanged"), { baseTemplate: "https://example.com/proxy" });
  await custom.loader.fetch("https://api.cloudflare.com/client/v4/accounts/whatever/ai/v1/rerank", post(requestBody));
  assert.equal(custom.calls[0].url, "https://example.com/proxy/rerank");
});
