// Google Gemini (Gemini API, generativelanguage.googleapis.com) behind Sorin's
// provider interface. Uses the same GEMINI_API_KEY the app already has for
// reading parts-order PDFs (lib/parts-order-extraction.js). Streams with
// server-sent events and supports function calling.
//
// Free tier: requests cost nothing but are rate-limited per minute and per
// day, and Google may use free-tier inputs to improve its products — so
// Sorin's tools never send phone numbers or emails (lib/orin/tools.js).
import { ProviderError } from "./errors.js";

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
export const GEMINI_KEY_NAME = "GEMINI_API_KEY";
export const geminiConfigured = () => !!process.env.GEMINI_API_KEY;

let fetchImpl = (...args) => fetch(...args);
/** Tests replace fetch. */
export function setGeminiFetch(fn) { fetchImpl = fn || ((...args) => fetch(...args)); }

// Gemini takes an OpenAPI-style schema subset: upper-case types, no
// additionalProperties/min/max, and an object needs at least one property.
function toGeminiSchema(schema) {
  if (!schema || typeof schema !== "object") return undefined;
  const out = {};
  if (schema.type) out.type = String(schema.type).toUpperCase();
  if (schema.description) out.description = schema.description;
  if (Array.isArray(schema.enum)) out.enum = schema.enum.map(String);
  if (schema.items) out.items = toGeminiSchema(schema.items);
  if (schema.properties) {
    out.properties = Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, toGeminiSchema(v)]));
    if (Array.isArray(schema.required) && schema.required.length) out.required = schema.required;
  }
  return out;
}

export function toGeminiTools(tools) {
  if (!tools.length) return undefined;
  return [{
    functionDeclarations: tools.map((t) => {
      const decl = { name: t.name, description: t.description };
      if (t.input_schema?.properties && Object.keys(t.input_schema.properties).length) decl.parameters = toGeminiSchema(t.input_schema);
      return decl;
    }),
  }];
}

/** One short, non-streamed reply (e.g. a conversation title). "" on any failure. */
export async function geminiQuickText({ model, prompt, maxTokens = 256, timeoutMs = 10000, json = false }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY || "" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: maxTokens, ...(json ? { responseMimeType: "application/json" } : {}) } }),
      signal: controller.signal,
    });
    if (!res.ok) return "";
    const data = await res.json();
    return (data?.candidates?.[0]?.content?.parts || []).filter((p) => p.text && !p.thought).map((p) => p.text).join("").trim();
  } catch (_) {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

const REFUSALS = new Set(["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "RECITATION", "IMAGE_SAFETY"]);

/** history: [{role:'user'|'assistant', content:string}], ending with the new user turn. */
export function createGeminiSession({ system, tools, history, limits }) {
  const contents = history.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }));
  let toolList = tools;
  let geminiTools = toGeminiTools(toolList);
  return {
    addTools: (more) => { toolList = [...toolList, ...more]; geminiTools = toGeminiTools(toolList); },
    requestSize: () => ({ system, tools: geminiTools, contents }),
    async turn({ model, onText, onStart, signal }) {
      const body = {
        systemInstruction: { parts: [{ text: system }] },
        contents,
        ...(geminiTools ? { tools: geminiTools } : {}),
        generationConfig: { maxOutputTokens: limits.maxTokens },
      };
      let res;
      try {
        res = await fetchImpl(`${GEMINI_API_BASE}/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
          method: "POST",
          // The key goes in a header, not the URL, so it never lands in logs.
          headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY || "" },
          body: JSON.stringify(body),
          signal,
        });
      } catch (err) {
        throw new ProviderError("connection", String(err?.message || err));
      }
      if (!res.ok) {
        let detail = "";
        try { detail = (await res.text()).slice(0, 300); } catch (_) { /* ignore */ }
        const s = res.status;
        if (s === 429 || s === 503 || s === 500 || s === 502 || s === 504) throw new ProviderError("rate", detail, s);
        if (s === 401 || s === 403) throw new ProviderError("auth", detail, s);
        if (s === 404 || (s === 400 && /not found|not supported|unknown model|is not available/i.test(detail))) throw new ProviderError("model", detail, s);
        throw new ProviderError("other", detail, s);
      }

      const parts = [];      // every part as received — replayed unchanged (thought signatures included)
      const calls = [];
      let finish = "";
      let blocked = "";
      let usage = {};
      let servedModel = model;
      const take = (chunk) => {
        if (chunk.promptFeedback?.blockReason) blocked = chunk.promptFeedback.blockReason;
        if (chunk.usageMetadata) usage = chunk.usageMetadata;
        if (chunk.modelVersion) servedModel = chunk.modelVersion;
        const cand = chunk.candidates?.[0];
        if (!cand) return;
        if (cand.finishReason) finish = cand.finishReason;
        for (const part of cand.content?.parts || []) {
          parts.push(part);
          onStart();
          if (part.functionCall) calls.push({ id: part.functionCall.id || `call_${calls.length}`, name: part.functionCall.name, input: part.functionCall.args || {}, geminiId: part.functionCall.id });
          else if (typeof part.text === "string" && part.text && !part.thought) onText(part.text);
        }
      };
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let cut;
        while ((cut = buffer.indexOf("\n\n")) >= 0) {
          const event = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          const data = event.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
          if (data) { try { take(JSON.parse(data)); } catch (_) { /* partial or non-JSON line */ } }
        }
      }
      if (buffer.trim().startsWith("data:")) { try { take(JSON.parse(buffer.trim().slice(5))); } catch (_) { /* ignore */ } }

      const stop = blocked || REFUSALS.has(finish) ? "refusal"
        : finish === "MAX_TOKENS" ? "max_tokens"
        : calls.length ? "tool"
        : finish === "MALFORMED_FUNCTION_CALL" ? "malformed" : "end";
      if (stop === "tool") contents.push({ role: "model", parts });
      const cached = Number(usage.cachedContentTokenCount) || 0;
      return {
        stop, calls, model: servedModel,
        usage: {
          input_tokens: Math.max(0, (Number(usage.promptTokenCount) || 0) - cached),
          cache_read_input_tokens: cached,
          output_tokens: (Number(usage.candidatesTokenCount) || 0) + (Number(usage.thoughtsTokenCount) || 0),
        },
      };
    },
    addToolResults(results) {
      contents.push({
        role: "user",
        parts: results.map((r) => {
          let response;
          try { response = JSON.parse(r.content); } catch (_) { response = { text: r.content }; }
          if (!response || typeof response !== "object" || Array.isArray(response)) response = { result: response };
          if (r.isError) response = { error: true, ...response };
          return { functionResponse: { ...(r.call.geminiId ? { id: r.call.geminiId } : {}), name: r.call.name, response } };
        }),
      });
    },
  };
}
