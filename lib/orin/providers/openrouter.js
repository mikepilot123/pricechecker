// OpenRouter adapter for Sorin: one key (OPENROUTER_API_KEY) reaches many
// models — free ones ("…:free") and paid ones like Google's Gemini — through
// an OpenAI-compatible Chat Completions API. Used when Sorin settings → AI &
// budget → AI service is "OpenRouter"; the model for each tier is picked there.
//
// Cost: OpenRouter reports what each call actually cost (usage.cost, US$), so
// the budget counts that figure rather than a price table that could drift.
import { ProviderError } from "./errors.js";
import { OPENAI_STYLE } from "./openai.js";

export const OPENROUTER_KEY_NAME = "OPENROUTER_API_KEY";
export const openRouterConfigured = () => Boolean(process.env[OPENROUTER_KEY_NAME]?.trim());
const ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";
// Shown on OpenRouter's dashboard so its usage is easy to tell apart.
const SITE_URL = () => process.env.OPENROUTER_SITE_URL || "https://pricechecker-cyan.vercel.app";
const SITE_NAME = "Sorin (JQ Electronics)";

let fetchImpl = (...args) => fetch(...args);
/** Tests swap in a stand-in for OpenRouter. */
export function setOpenRouterFetch(fn) { fetchImpl = fn || ((...args) => fetch(...args)); }

export function createOpenRouterSession({ system, tools, history, limits }) {
  const messages = [{ role: "system", content: `${system}\n\n${OPENAI_STYLE}` }, ...history];
  const functions = tools.map((tool) => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.input_schema },
  }));
  const request = {
    messages,
    ...(functions.length ? { tools: functions, parallel_tool_calls: false } : {}),
    max_tokens: Math.min(limits.maxTokens, 4000),
    stream: true,
    // Ask OpenRouter to report token counts and the call's real cost.
    usage: { include: true },
  };
  return {
    requestSize: () => request,
    maxTokens: request.max_tokens,
    async turn({ model, signal, onStart, onText }) {
      let response;
      try {
        response = await fetchImpl(ENDPOINT, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${process.env[OPENROUTER_KEY_NAME].trim()}`,
            "HTTP-Referer": SITE_URL(),
            "X-Title": SITE_NAME,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ ...request, model }),
          signal,
        });
      } catch {
        // OpenRouter may have received this request even if the connection failed.
        onStart();
        throw new ProviderError("connection", "OpenRouter request interrupted");
      }
      if (!response.ok) {
        const status = response.status;
        // 402: out of OpenRouter credit. 404: unknown model or none offering tools.
        const kind = status === 401 || status === 403 ? "auth"
          : status === 404 || status === 400 ? "model"
          : status === 402 || status === 429 || status >= 500 ? "rate" : "other";
        throw new ProviderError(kind, "OpenRouter rejected the request", status);
      }
      onStart();

      let content = "";
      let finish;
      let usage;
      let servedBy = model;
      const pending = new Map();
      let buffer = "";
      const consume = (line) => {
        if (!line.startsWith("data:")) return; // OpenRouter also sends ": OPENROUTER PROCESSING" keep-alives
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") return;
        const event = JSON.parse(data);
        if (event.error) throw new ProviderError("other", "OpenRouter stream failed");
        if (event.model) servedBy = event.model;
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
          const index = part.index ?? pending.size;
          const call = pending.get(index) || { id: "", type: "function", function: { name: "", arguments: "" } };
          if (part.id) call.id = part.id;
          if (part.function?.name) call.function.name += part.function.name;
          if (part.function?.arguments) call.function.arguments += part.function.arguments;
          pending.set(index, call);
        }
      };
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) consume(line);
      }
      if (buffer) consume(buffer);
      if (!finish) throw new ProviderError("connection", "OpenRouter stream ended early");

      // Some models report "stop" even when they called a tool: go by what arrived.
      let stop = finish === "length" ? "max_tokens" : finish === "content_filter" ? "refusal" : "end";
      let calls = [];
      if (pending.size) {
        const toolCalls = [...pending.values()].map((c, i) => ({ ...c, id: c.id || `call_${Date.now()}_${i}` }));
        try {
          calls = toolCalls.map((call) => {
            const input = call.function.arguments ? JSON.parse(call.function.arguments) : {};
            if (!call.function.name || !input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid tool call");
            return { id: call.id, name: call.function.name, input };
          });
          stop = calls.length ? "tool" : "malformed";
          if (calls.length) messages.push({ role: "assistant", content: content || null, tool_calls: toolCalls });
        } catch {
          stop = "malformed";
        }
      }
      const cached = usage?.prompt_tokens_details?.cached_tokens || 0;
      return { stop, calls, model: servedBy, usage: {
        input_tokens: Math.max(0, (Number(usage?.prompt_tokens) || 0) - cached),
        cache_read_input_tokens: cached,
        output_tokens: Number(usage?.completion_tokens) || 0,
        // What OpenRouter charged for this call, in US$ (0 for free models).
        ...(Number.isFinite(Number(usage?.cost)) ? { cost_usd: Number(usage.cost) } : {}),
      } };
    },
    addToolResults(results) {
      for (const result of results) {
        messages.push({ role: "tool", tool_call_id: result.call.id, content: result.content });
      }
    },
  };
}
