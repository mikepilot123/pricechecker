import { CHANGE_REQUEST, CHANGE_WORDS } from "./change-tools.js";
// Sorin's real-time voice: Gemini Live (speech in, speech out over one
// WebSocket), the same kind of voice model the Gemini app uses.
//
// The browser talks to Google directly, so audio isn't relayed through
// Vercel (that's what makes it near-instant). The server's part:
//   1. createLiveToken — mints a short-lived token with Sorin's instructions,
//      voice and the caller's permitted tools LOCKED into it, so the page
//      can't change what the model is told or what it may call. The API key
//      never leaves the server.
//   2. runLiveTools — runs the tool calls the model makes, with the same
//      permission checks as typed chat (role, device sections, note rules).
//   3. saveLiveTurn — keeps each spoken exchange in the conversation history.
import { toGeminiTools } from "./providers/gemini.js";
import { toolsFor, runTool } from "./tools.js";
import { ORIN_SYSTEM_PROMPT, preamble, NOTE_REQUEST, AFFIRMATIVE } from "./agent.js";
import { createConversation, claimConversation, appendMessage } from "./store.js";
import { shortTitle } from "./titles.js";
import { isGeminiVoice } from "./speech.js";

const AUTH_TOKENS_URL = "https://generativelanguage.googleapis.com/v1beta/auth_tokens";
export const LIVE_WS_URL = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
const TOKEN_TIMEOUT_MS = 10000;
const MAX_CALLS_PER_REQUEST = 6;

export class LiveError extends Error {
  constructor(message, { code = "unavailable" } = {}) {
    super(message);
    this.name = "LiveError";
    this.code = code;
  }
}

let fetchImpl = (...args) => fetch(...args);
/** Tests replace fetch. */
export function setLiveFetch(fn) { fetchImpl = fn || ((...args) => fetch(...args)); }

export const LIVE_PROMPT = `You're in a live, spoken conversation with someone at the shop (voice in, voice out). Talk like a capable colleague on a call: natural, warm and brief.
- Lead with the answer in one short sentence, then add only what's needed. A couple of sentences is usually enough; offer more detail instead of reading lists out.
- Before a lookup that might take a moment, you can say a few words like "Let me check." Never read out repair numbers, IDs or links; describe repairs by customer and device.
- Round money sensibly when speaking ("about four hundred and fifty dollars"), and say "TT dollars" only when it isn't obvious.
- If you didn't catch something, ask briefly. If the person interrupts, stop and follow them.
- Before adding a note, say what you'll add if it isn't already clear from what they said.`;

function buildSetup({ model, voice, ctx, page }) {
  const tools = toGeminiTools(toolsFor(ctx));
  const system = `${ORIN_SYSTEM_PROMPT}\n\n${LIVE_PROMPT}\n\n${preamble(ctx, { ...(page || {}), voice: true })}`;
  return {
    model: `models/${model}`,
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
    },
    systemInstruction: { parts: [{ text: system }] },
    ...(tools ? { tools } : {}),
    // Server-side end-of-speech: ~0.5 s of silence ends your turn.
    realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: 500, prefixPaddingMs: 200 } },
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    contextWindowCompression: { slidingWindow: {} },
  };
}

async function requestToken(body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TOKEN_TIMEOUT_MS);
  try {
    const res = await fetchImpl(AUTH_TOKENS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, ok: res.ok, data };
  } catch (_) {
    return { status: 0, ok: false, data: {} };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A single-use token, valid to start a session for 1 minute and to talk for
 * 30, locked to Sorin's setup for this caller. Tries each configured Live
 * model in turn.
 */
export async function createLiveToken({ settings, ctx, page = null }) {
  if (!process.env.GEMINI_API_KEY) throw new LiveError("Live voice needs GEMINI_API_KEY on the server.", { code: "no-key" });
  const voice = isGeminiVoice(settings.voice?.name) ? settings.voice.name : "Kore";
  const now = Date.now();
  const times = {
    uses: 1,
    expireTime: new Date(now + 30 * 60_000).toISOString(),
    newSessionExpireTime: new Date(now + 60_000).toISOString(),
  };
  let lastStatus = 0;
  for (const model of settings.voice?.liveModels || []) {
    const setup = buildSetup({ model, voice, ctx, page });
    // Body = the AuthToken resource with the setup locked in (bidiGenerateContentSetup).
    // This shape was checked against Google's endpoint: it passes validation.
    const r = await requestToken({ ...times, bidiGenerateContentSetup: setup });
    lastStatus = r.status;
    if (r.ok && r.data?.name) return { token: r.data.name, model, voice, wsUrl: LIVE_WS_URL, expiresAt: times.expireTime };
    const reason = String(r.data?.error?.details?.[0]?.reason || r.data?.error?.status || "");
    if (/API_KEY_INVALID|PERMISSION_DENIED|UNAUTHENTICATED/.test(reason) || r.status === 401 || r.status === 403) {
      throw new LiveError("Google rejected the Gemini API key for live voice.", { code: "auth" });
    }
    if (r.status === 429) break;
    console.error(`Sorin live token failed for ${model}: HTTP ${r.status} ${String(r.data?.error?.message || "").slice(0, 200)}`);
  }
  throw lastStatus === 429
    ? new LiveError("Live voice has reached its free limit for now.", { code: "limit" })
    : new LiveError("Live voice isn't available right now.");
}

/** Runs the model's tool calls with typed chat's permission checks. */
export async function runLiveTools({ calls, heard = "", lastAnswer = "", ctx, settings }) {
  const list = (Array.isArray(calls) ? calls : []).slice(0, MAX_CALLS_PER_REQUEST);
  const said = String(heard || "");
  const toolCtx = {
    ...ctx,
    allowNotes: ctx.allowNotes ?? settings.allowNotes,
    perms: ctx.perms ?? settings.permissions,
    // A note needs the person's own words (what Gemini heard them say) to ask for one.
    noteIntent: NOTE_REQUEST.test(said) || (AFFIRMATIVE.test(said) && /\bnote\b/i.test(String(lastAnswer || ""))),
    changeIntent: CHANGE_REQUEST.test(said) || (AFFIRMATIVE.test(said) && CHANGE_WORDS.test(String(lastAnswer || ""))),
    notesWritten: 0,
  };
  const results = [];
  for (const call of list) {
    const name = String(call?.name || "");
    const { content } = await runTool(name, call?.args && typeof call.args === "object" ? call.args : {}, toolCtx);
    let response;
    try { response = JSON.parse(content); } catch (_) { response = { result: content }; }
    if (!response || typeof response !== "object" || Array.isArray(response)) response = { result: response };
    results.push({ id: String(call?.id || ""), name, response });
  }
  return results;
}

/** Keeps a spoken exchange in the conversation (created on the first turn). */
export async function saveLiveTurn({ conversationId = "", user = "", assistant = "", model = "", ctx }) {
  const owner = { deviceId: ctx.deviceId, role: ctx.role };
  const you = String(user || "").trim().slice(0, 4000);
  const sorin = String(assistant || "").trim().slice(0, 8000);
  if (!you && !sorin) return conversationId || "";
  let id = String(conversationId || "");
  if (id && !(await claimConversation(id, owner))) id = "";
  if (!id) id = await createConversation({ ...owner, title: shortTitle(you || sorin) });
  if (you) await appendMessage(id, { role: "user", content: you, meta: { live: true } });
  if (sorin) await appendMessage(id, { role: "assistant", content: sorin, model: String(model).slice(0, 60), costUsd: 0, meta: { live: true } });
  return id;
}
