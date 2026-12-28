import { EMBEDDING_MODEL, EMBEDDING_DIMENSIONS, RERANK_MODEL } from "./models.mjs";

export const MAX_BODY_BYTES = 512 * 1024;
export const MAX_DOCUMENTS = 64;
export const DEFAULT_RERANK_TIMEOUT_MS = 25_000;

function failure(status, code) {
  return Response.json({ error: { type: status < 500 ? "invalid_request_error" : "upstream_error", code, message: code } }, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

function responseHeaders(response) {
  const headers = new Headers(response.headers);
  for (const name of ["content-length", "content-encoding", "etag", "content-md5", "digest"]) headers.delete(name);
  headers.set("content-type", "application/json");
  headers.set("cache-control", "no-store");
  return headers;
}

function rerankInput(body) {
  if (typeof body.query !== "string" || !body.query.trim()) return "invalid_query";
  if (!Array.isArray(body.documents) || body.documents.length === 0) return "invalid_documents";
  if (body.documents.length > MAX_DOCUMENTS) return "too_many_documents";
  const documents = body.documents.map(item => typeof item === "string" ? item : item?.text);
  if (documents.some(text => typeof text !== "string" || !text.trim())) return "invalid_document";
  if (body.top_n !== undefined && (!Number.isInteger(body.top_n) || body.top_n < 1 || body.top_n > documents.length)) return "invalid_top_n";
  if (body.return_documents !== undefined && typeof body.return_documents !== "boolean") return "invalid_return_documents";
  return { query: body.query, contexts: documents.map(text => ({ text })), top_k: body.top_n ?? documents.length };
}

function rerankResults(payload, body) {
  const response = payload?.success === false ? null : payload?.result?.response;
  if (!Array.isArray(response) || response.length === 0) return null;
  const seen = new Set();
  for (const item of response) {
    if (!Number.isSafeInteger(item?.id) || item.id < 0 || item.id >= body.documents.length || seen.has(item.id) ||
        typeof item.score !== "number" || !Number.isFinite(item.score)) return null;
    seen.add(item.id);
  }
  return [...response].sort((a, b) => b.score - a.score).slice(0, body.top_n ?? body.documents.length).map(({ id, score }) => ({
    index: id,
    relevance_score: score,
    ...(body.return_documents ? { document: { text: typeof body.documents[id] === "string" ? body.documents[id] : body.documents[id].text } } : {}),
  }));
}

function validEmbeddings(payload, count) {
  if (!Array.isArray(payload?.data) || payload.data.length !== count) return false;
  const seen = new Set();
  return payload.data.every(item => {
    if (!Number.isSafeInteger(item?.index) || item.index < 0 || item.index >= count || seen.has(item.index)) return false;
    seen.add(item.index);
    return Array.isArray(item.embedding) && item.embedding.length === EMBEDDING_DIMENSIONS &&
      item.embedding.every(value => typeof value === "number" && Number.isFinite(value));
  });
}

function retrievalChatQuery(body) {
  const messages = body?.messages;
  if (!Array.isArray(messages) || body.stream === true) return null;
  const userMessages = messages.filter(message => message?.role === "user");
  if (userMessages.length !== 1 || typeof userMessages[0]?.content !== "string" || !userMessages[0].content.trim()) return null;
  return userMessages[0].content;
}

function base64Embedding(embedding) {
  const bytes = new Uint8Array(new Float32Array(embedding).buffer);
  let binary = "";
  for (const value of bytes) binary += String.fromCharCode(value);
  return btoa(binary);
}

function encodeEmbeddings(payload) {
  return { ...payload, data: payload.data.map(item => ({ ...item, embedding: base64Embedding(item.embedding) })) };
}

function probeCompletion(model) {
  return Response.json({
    id: "magpie-retrieval-probe",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content: "Retrieval endpoint is ready." }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}

async function probeRetrieval(fetchImpl, url, init, model, query, timeoutMs) {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json");
  if (model === EMBEDDING_MODEL) {
    url.pathname = url.pathname.replace(/\/v1\/chat\/completions\/?$/, "/v1/embeddings");
    const response = await fetchImpl(url.href, { ...init, method: "POST", headers, body: JSON.stringify({ model, input: query }) });
    if (!response.ok) return response;
    const payload = await response.clone().json().catch(() => null);
    return validEmbeddings(payload, 1) ? probeCompletion(model) : failure(502, "invalid_embedding_response");
  }
  url.pathname = url.pathname.replace(/\/v1\/chat\/completions\/?$/, "/v1/rerank");
  const body = { model: RERANK_MODEL, query, documents: [query], top_n: 1 };
  const input = { query, contexts: [{ text: query }], top_k: 1 };
  const request = new Request(url.href, { method: "POST", headers });
  const response = await rerank(fetchImpl, url, { ...init, method: "POST", headers }, request, input, body, timeoutMs);
  if (!response.ok) return response;
  const payload = await response.clone().json().catch(() => null);
  return Array.isArray(payload?.results) && payload.results.length === 1 ? probeCompletion(model) : failure(502, "invalid_rerank_response");
}

async function rerank(fetchImpl, url, init, request, input, body, timeoutMs) {
  url.pathname = url.pathname.replace(/\/v1\/rerank\/?$/, "/run/" + RERANK_MODEL);
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  headers.set("content-type", "application/json");
  const controller = new AbortController();
  const callerSignal = init?.signal ?? request.signal;
  const cancel = () => controller.abort(callerSignal.reason);
  callerSignal.throwIfAborted();
  callerSignal.addEventListener("abort", cancel, { once: true });
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new DOMException("Rerank timed out", "TimeoutError");
        controller.abort(error);
        reject(error);
      }, timeoutMs);
    });
    const perform = async () => {
      const response = await fetchImpl(url.href, { ...init, method: "POST", headers, body: JSON.stringify(input), signal: controller.signal });
      if (!response.ok) return response;
      const payload = await response.json().catch(() => null);
      const results = rerankResults(payload, body);
      if (!results) return failure(502, "invalid_rerank_response");
      return new Response(JSON.stringify({ results }), { status: response.status, headers: responseHeaders(response) });
    };
    return await Promise.race([perform(), deadline]);
  } catch (error) {
    if (callerSignal.aborted) throw callerSignal.reason;
    if (controller.signal.reason?.name === "TimeoutError") return failure(504, "rerank_timeout");
    throw error;
  } finally {
    clearTimeout(timer);
    callerSignal.removeEventListener("abort", cancel);
  }
}

export function retrievalFetch(fetchImpl, { rerankTimeoutMs = DEFAULT_RERANK_TIMEOUT_MS } = {}) {
  if (!Number.isSafeInteger(rerankTimeoutMs) || rerankTimeoutMs < 1) throw new TypeError("rerankTimeoutMs must be a positive integer");
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method !== "POST") return fetchImpl(input, init);
    // The official loader serializes JSON bodies before calling this fetch.
    if (typeof init?.body !== "string") return fetchImpl(input, init);
    let body;
    try { body = JSON.parse(init.body); } catch { return fetchImpl(input, init); }
    const chatProbe = url.pathname.match(/\/ai\/v1\/chat\/completions\/?$/);
    const model = body?.model;
    const chatQuery = chatProbe && (model === EMBEDDING_MODEL || model === RERANK_MODEL) ? retrievalChatQuery(body) : null;
    if (chatQuery !== null) {
      if (new TextEncoder().encode(init.body).byteLength > MAX_BODY_BYTES) return failure(413, "request_too_large");
      return probeRetrieval(fetchImpl, url, init, model, chatQuery, rerankTimeoutMs);
    }
    const endpoint = url.pathname.match(/\/ai\/v1\/(embeddings|rerank)\/?$/)?.[1];
    if (!endpoint) return fetchImpl(input, init);
    const target = endpoint === "rerank" ? RERANK_MODEL : EMBEDDING_MODEL;
    if (body?.model !== target) return fetchImpl(input, init);
    if (new TextEncoder().encode(init.body).byteLength > MAX_BODY_BYTES) return failure(413, "request_too_large");
    const request = new Request(input, init);
    if (endpoint === "rerank" && body?.model === RERANK_MODEL) {
      const converted = rerankInput(body);
      if (typeof converted === "string") return failure(converted === "too_many_documents" ? 413 : 422, converted);
      return rerank(fetchImpl, url, init, request, converted, body, rerankTimeoutMs);
    }
    if (endpoint === "embeddings" && body?.model === EMBEDDING_MODEL) {
      const texts = typeof body.input === "string" ? [body.input] : body.input;
      if (!Array.isArray(texts) || !texts.length || texts.some(value => typeof value !== "string" || !value.trim())) return failure(422, "invalid_embedding_input");
      if (body.encoding_format !== undefined && body.encoding_format !== "float" && body.encoding_format !== "base64") return failure(422, "unsupported_embedding_encoding");
      let upstreamInit = init;
      if (body.encoding_format === "base64") {
        const upstreamBody = { ...body };
        delete upstreamBody.encoding_format;
        upstreamInit = { ...init, body: JSON.stringify(upstreamBody) };
      }
      const response = await fetchImpl(input, upstreamInit);
      if (!response.ok) return response;
      const payload = await response.clone().json().catch(() => null);
      if (!validEmbeddings(payload, texts.length)) return failure(502, "invalid_embedding_response");
      if (body.encoding_format !== "base64") return response;
      return new Response(JSON.stringify(encodeEmbeddings(payload)), { status: response.status, headers: responseHeaders(response) });
    }
    return fetchImpl(input, init);
  };
}
