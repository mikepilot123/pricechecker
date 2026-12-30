// Claude (Anthropic Messages API, official SDK) behind Sorin's provider
// interface — see lib/orin/agent.js for the loop that drives a session.
import Anthropic from "@anthropic-ai/sdk";
import { ProviderError } from "./errors.js";
import { LOAD_TOOLS } from "../tool-areas.js";

let clientFactory = () => new Anthropic();
export function setAnthropicClientFactory(factory) { clientFactory = factory || (() => new Anthropic()); }
export const anthropicConfigured = () => !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
export const ANTHROPIC_KEY_NAME = "ANTHROPIC_API_KEY";

/**
 * A conversation with Claude. history: [{role:'user'|'assistant', content:string}],
 * ending with the new user turn.
 */
export function createAnthropicSession({ system, tools, history, tier, limits }) {
  const client = clientFactory();
  const messages = history.map((m) => ({ role: m.role, content: m.content }));
  const systemBlocks = [{ type: "text", text: system, cache_control: { type: "ephemeral" } }];
  // The lookups every chat starts with (up to load_tools) are cached on their own, so
  // chats that go on to load different tools still share them.
  let toolList = tools?.map((t) => (t.name === LOAD_TOOLS ? { ...t, cache_control: { type: "ephemeral" } } : t));
  return {
    addTools: (more) => { toolList = [...(toolList || []), ...more]; },
    requestSize: () => ({ system: systemBlocks, tools: toolList, messages }),
    async turn({ model, onText, onStart, signal }) {
      const params = {
        model,
        max_tokens: limits.maxTokens,
        system: systemBlocks,
        tools: toolList,
        messages,
        cache_control: { type: "ephemeral" },
        output_config: { effort: limits.effort },
      };
      let message;
      try {
        const stream = tier === "advanced"
          // Sonnet 5.5: a request declined by a safety classifier is re-run on a fallback model.
          ? client.beta.messages.stream({ ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" })
          : client.messages.stream(params);
        if (signal) signal.addEventListener("abort", () => stream.abort(), { once: true });
        stream.on("text", (delta) => { onStart(); onText(delta); });
        stream.on("streamEvent", () => onStart());
        message = await stream.finalMessage();
      } catch (err) {
        if (err instanceof Anthropic.APIConnectionError) throw new ProviderError("connection", err.message);
        if (err instanceof Anthropic.RateLimitError) throw new ProviderError("rate", err.message, 429);
        if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) throw new ProviderError("auth", err.message, err.status);
        if (err instanceof Anthropic.NotFoundError) throw new ProviderError("model", err.message, 404);
        if (err instanceof Anthropic.APIError) throw new ProviderError(err.status >= 500 ? "rate" : "other", err.message, err.status);
        throw new ProviderError("connection", String(err?.message || err));
      }
      const calls = message.content.filter((b) => b.type === "tool_use").map((b) => ({ id: b.id, name: b.name, input: b.input }));
      const stop = message.stop_reason === "refusal" ? "refusal"
        : message.stop_reason === "max_tokens" ? "max_tokens"
        : message.stop_reason === "pause_turn" ? "pause"
        : message.stop_reason === "tool_use" && calls.length ? "tool" : "end";
      // Pass the assistant turn back unchanged (thinking blocks included).
      if (stop === "tool" || stop === "pause") messages.push({ role: "assistant", content: message.content });
      return { stop, calls, model: message.model || model, usage: message.usage || {} };
    },
    addToolResults(results) {
      messages.push({ role: "user", content: results.map((r) => ({
        type: "tool_result", tool_use_id: r.call.id, content: r.content, ...(r.isError ? { is_error: true } : {}),
      })) });
    },
  };
}
