// OpenAI Chat Completions adapter for Sorin's streaming and tool loop.
import { createHash } from "node:crypto";
import { ProviderError } from "./errors.js";
import { openAiReasoning } from "../config.js";

export const OPENAI_KEY_NAME = "OPENAI_API_KEY";
export const openAiConfigured = () => Boolean(process.env[OPENAI_KEY_NAME]?.trim());

// GPT models lean on bullet points and headings; this keeps their answers in
// digested prose. Appended to the (unchanging) system prompt, so it caches too.
export const OPENAI_STYLE = `Formatting for this app: be brief. Answer only what was asked and stop — for a lookup give the answer (a short list, one line per item) and nothing more. No "what this means" or interpretation section, no commentary on revenue, payments or cash flow, no recap, and no closing offer such as "If you want, I can…". Plain prose, no headings or bold labels like "Summary:" or "Key points:"; use a short list only for several separate items the person must act on or check. Don't mention field names or technical details. Keep a typical answer under about 80 words plus any list.`;

/**
 * conversationKey: routes this conversation's requests to the same OpenAI
 * cache (prompt_cache_key), so each follow-up reuses the previous request's
 * cached start instead of landing on a machine that hasn't seen it.
 */
export function createOpenAiSession({ system, tools, history, limits, conversationKey = "" }) {
  const messages = [{ role: "developer", content: `${system}\n\n${OPENAI_STYLE}` }, ...history];
  const cacheKey = conversationKey ? "sorin-" + createHash("sha256").update(String(conversationKey)).digest("hex").slice(0, 24) : undefined;
  const functions = tools.map((tool) => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.input_schema },
  }));
  const request = {
    messages,
    ...(functions.length ? { tools: functions, parallel_tool_calls: false } : {}),
    max_completion_tokens: Math.min(limits.maxTokens, 2000),
    store: false,
    stream: true,
    stream_options: { include_usage: true },
    ...(cacheKey ? { prompt_cache_key: cacheKey } : {}),
  };
  return {
    requestSize: () => request,
    maxTokens: request.max_completion_tokens,
    async turn({ model, signal, onStart, onText }) {
      let response;
      try {
        response = await fetch("https://api.openai.com/v1/chat/completions", {
          method: "POST",
          headers: { Authorization: `Bearer ${process.env[OPENAI_KEY_NAME].trim()}`, "Content-Type": "application/json" },
          // Per model: GPT-6 Luna takes tools on Chat Completions only with "none".
          body: JSON.stringify({ ...request, model, reasoning_effort: openAiReasoning(model) }),
          signal,
        });
      } catch {
        // The provider may have received this request even if the connection failed.
        onStart();
        throw new ProviderError("connection", "OpenAI request interrupted");
      }
      if (!response.ok) {
        const status = response.status;
        const kind = status === 401 || status === 403 ? "auth"
          : status === 404 ? "model"
          : status === 429 || status >= 500 ? "rate" : "other";
        throw new ProviderError(kind, "OpenAI rejected the request", status);
      }
      onStart();

      let content = "";
      let finish;
      let usage;
      const pending = new Map();
      let buffer = "";
      const consume = (line) => {
        if (!line.startsWith("data:")) return;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") return;
        const event = JSON.parse(data);
        if (event.error) throw new ProviderError("other", "OpenAI stream failed");
        if (event.usage) usage = event.usage;
        const choice = event.choices?.[0];
        if (!choice) return;
        if (choice.finish_reason) finish = choice.finish_reason;
        const delta = choice.delta;
        if (delta?.content) {
          content += delta.content;
          onText(delta.content);
        }
        for (const part of delta?.tool_calls || []) {
          const call = pending.get(part.index) || { id: "", type: "function", function: { name: "", arguments: "" } };
          if (part.id) call.id = part.id;
          if (part.function?.name) call.function.name += part.function.name;
          if (part.function?.arguments) call.function.arguments += part.function.arguments;
          pending.set(part.index, call);
        }
      };
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) consume(line);
      }
      if (buffer) consume(buffer);
      if (!finish || !Number.isFinite(usage?.prompt_tokens) || !Number.isFinite(usage?.completion_tokens)) {
        throw new ProviderError("connection", "OpenAI stream ended without final usage");
      }

      let stop = finish === "length" ? "max_tokens" : finish === "content_filter" ? "refusal" : "end";
      let calls = [];
      if (finish === "tool_calls") {
        const toolCalls = [...pending.values()];
        try {
          calls = toolCalls.map((call) => {
            const input = JSON.parse(call.function.arguments);
            if (!call.id || !call.function.name || !input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid tool call");
            return { id: call.id, name: call.function.name, input };
          });
          stop = calls.length ? "tool" : "malformed";
          if (calls.length) messages.push({ role: "assistant", content: content || null, tool_calls: toolCalls });
        } catch {
          stop = "malformed";
        }
      }
      const cached = usage.prompt_tokens_details?.cached_tokens || 0;
      return { stop, calls, model, usage: {
        input_tokens: Math.max(0, usage.prompt_tokens - cached),
        cache_read_input_tokens: cached,
        output_tokens: usage.completion_tokens,
      } };
    },
    addToolResults(results) {
      for (const result of results) {
        messages.push({ role: "tool", tool_call_id: result.call.id, content: result.content });
      }
    },
  };
}
