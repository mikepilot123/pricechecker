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

// What OpenRouter (or the model's own provider) said went wrong, in a line.
function reasonOf(error) {
  if (!error) return "";
  let raw = error.metadata?.raw;
  if (raw && typeof raw !== "string") raw = JSON.stringify(raw);
  try { const inner = JSON.parse(raw); raw = inner?.error?.message || inner?.message || raw; } catch (_) { /* plain text */ }
  const who = error.metadata?.provider_name ? `${error.metadata.provider_name}: ` : "";
  return `${who}${raw || error.message || ""}`;
}
// Models that refuse a "system" message (Google's Gemma: "Developer instruction is not enabled").
const NO_SYSTEM_ROLE = /gemma/i;
const SYSTEM_REFUSED = /developer instruction|system (prompt|message|instruction|role)|role.{0,20}system/i;

export function createOpenRouterSession({ system, tools, history, limits }) {
  const instructions = `${system}\n\n${OPENAI_STYLE}`;
  const messages = [{ role: "system", content: instructions }, ...history];
  // The same conversation with the instructions folded into the first message, for models without a system role.
  const withoutSystem = () => {
    const [, ...rest] = messages;
    const firstUser = rest.findIndex((m) => m.role === "user");
    if (firstUser < 0) return [{ role: "user", content: instructions }, ...rest];
    return rest.map((m, i) => (i === firstUser ? { ...m, content: `[Instructions for you, Sorin]\n${instructions}\n\n[Message]\n${m.content}` } : m));
  };
  const asFunction = (tool) => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.input_schema },
  });
  const functions = tools.map(asFunction);
  const request = {
    messages,
    ...(functions.length ? { tools: functions, parallel_tool_calls: false } : {}),
    // Same output cap as OpenAI, and low reasoning effort (hidden reasoning tokens are billed as output).
    max_tokens: Math.min(limits.maxTokens, limits.outputCap || 2000),
    reasoning: { effort: "low" },
    stream: true,
    // Ask OpenRouter to report token counts and the call's real cost.
    usage: { include: true },
  };
  return {
    addTools: (more) => { request.tools = [...(request.tools || []), ...more.map(asFunction)]; },
    requestSize: () => request,
    maxTokens: request.max_tokens,
    async turn(args) {
      // A model that refuses system instructions gets them in the first message instead.
      if (NO_SYSTEM_ROLE.test(args.model)) return this.send(args, withoutSystem());
      try {
        return await this.send(args, messages);
      } catch (err) {
        // Refused before anything was shown: try once more without the system message.
        if (err instanceof ProviderError && !err.streamed && SYSTEM_REFUSED.test(err.reason)) return this.send(args, withoutSystem());
        throw err;
      }
    },
    async send({ model, signal, onStart, onText }, sent) {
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
          body: JSON.stringify({ ...request, messages: sent, model }),
          signal,
        });
      } catch {
        // OpenRouter may have received this request even if the connection failed.
        onStart();
        throw new ProviderError("connection", "OpenRouter request interrupted");
      }
      if (!response.ok) {
        const status = response.status;
        const reason = await response.json().then((b) => reasonOf(b?.error)).catch(() => "");
        // 402: out of OpenRouter credit. 404: unknown model or none offering tools.
        const kind = status === 401 || status === 403 ? "auth"
          : status === 404 || status === 400 ? "model"
          : status === 402 || status === 429 || status >= 500 ? "rate" : "other";
        throw new ProviderError(kind, "OpenRouter rejected the request", status, reason);
      }
      let shown = false; // has any of the answer reached the screen?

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
        if (event.error) {
          const err = new ProviderError(event.error.code === 429 ? "rate" : "other", "OpenRouter stream failed", event.error.code, reasonOf(event.error));
          err.streamed = shown;
          throw err;
        }
        if (event.model) servedBy = event.model;
        if (event.usage) usage = event.usage;
        const choice = event.choices?.[0];
        if (!choice) return;
        if (choice.finish_reason) finish = choice.finish_reason;
        const delta = choice.delta;
        if (delta?.content) {
          if (!shown) { shown = true; onStart(); }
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
      if (!shown) onStart();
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
      // Keep the system-less copy in step: it's rebuilt from `messages` on each turn.
      for (const result of results) {
        messages.push({ role: "tool", tool_call_id: result.call.id, content: result.content });
      }
    },
  };
}
