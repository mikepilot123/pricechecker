// Sorin's spoken voice: Gemini's text-to-speech (the same family of voices
// Google uses for Gemini), through the app's existing GEMINI_API_KEY.
//
// One request per piece of text → a WAV the browser plays. Models are tried in
// order: one that's over its free-tier limit is skipped for a minute, one that
// doesn't exist (renamed or retired) for an hour. When none can answer, the
// page falls back to the device's own voice, so speaking never just stops.
import { Buffer } from "node:buffer";

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const REQUEST_TIMEOUT_MS = 25000;
export const MAX_SPEECH_CHARS = 900;

// Gemini's prebuilt voices and Google's one-word description of each.
export const GEMINI_VOICES = [
  ["Kore", "Firm"], ["Puck", "Upbeat"], ["Zephyr", "Bright"], ["Charon", "Informative"], ["Fenrir", "Excitable"],
  ["Leda", "Youthful"], ["Orus", "Firm"], ["Aoede", "Breezy"], ["Callirrhoe", "Easy-going"], ["Autonoe", "Bright"],
  ["Enceladus", "Breathy"], ["Iapetus", "Clear"], ["Umbriel", "Easy-going"], ["Algieba", "Smooth"], ["Despina", "Smooth"],
  ["Erinome", "Clear"], ["Algenib", "Gravelly"], ["Rasalgethi", "Informative"], ["Laomedeia", "Upbeat"], ["Achernar", "Soft"],
  ["Alnilam", "Firm"], ["Schedar", "Even"], ["Gacrux", "Mature"], ["Pulcherrima", "Forward"], ["Achird", "Friendly"],
  ["Zubenelgenubi", "Casual"], ["Vindemiatrix", "Gentle"], ["Sadachbia", "Lively"], ["Sadaltager", "Knowledgeable"], ["Sulafat", "Warm"],
].map(([name, style]) => ({ name, style }));
export const isGeminiVoice = (name) => GEMINI_VOICES.some((v) => v.name === name);

export class SpeechError extends Error {
  constructor(message, { code = "unavailable" } = {}) {
    super(message);
    this.name = "SpeechError";
    this.code = code; // "no-key" | "limit" | "unavailable"
  }
}

let fetchImpl = (...args) => fetch(...args);
/** Tests replace fetch. */
export function setSpeechFetch(fn) { fetchImpl = fn || ((...args) => fetch(...args)); }

// Per server instance: models to skip for a while.
const skipUntil = new Map();
export function resetSpeechCooldowns() { skipUntil.clear(); }

/** 16-bit little-endian PCM → a WAV file. */
export function pcmToWav(pcm, sampleRate = 24000, channels = 1) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * Speaks `text` in a Gemini voice. Returns { audio: base64, mimeType, model }.
 * Throws SpeechError when no model can answer.
 */
export async function synthesizeSpeech({ text, voice, models }) {
  if (!process.env.GEMINI_API_KEY) throw new SpeechError("The Gemini voice needs GEMINI_API_KEY on the server.", { code: "no-key" });
  const clean = String(text || "").replace(/\s+/g, " ").trim().slice(0, MAX_SPEECH_CHARS);
  if (!clean) throw new SpeechError("Nothing to say.");
  const voiceName = isGeminiVoice(voice) ? voice : "Kore";
  let sawLimit = false;
  for (const model of models) {
    if ((skipUntil.get(model) || 0) > Date.now()) { sawLimit = true; continue; }
    let res;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      res = await fetchImpl(`${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
        body: JSON.stringify({
          // Only the words to speak: some speech models read any instruction aloud.
          contents: [{ role: "user", parts: [{ text: clean }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } },
          },
        }),
        signal: controller.signal,
      });
    } catch (_) {
      continue; // network hiccup or timeout: try the next model
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 429) { skipUntil.set(model, Date.now() + 60_000); sawLimit = true; continue; }
    if (res.status === 404 || res.status === 400) { skipUntil.set(model, Date.now() + 60 * 60_000); continue; }
    if (!res.ok) continue;
    const data = await res.json().catch(() => null);
    const part = (data?.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData?.data);
    if (!part) continue;
    const mime = String(part.inlineData.mimeType || "");
    if (/wav|mpeg|mp3|ogg/i.test(mime)) return { audio: part.inlineData.data, mimeType: mime, model };
    // Raw PCM ("audio/L16;codec=pcm;rate=24000") → WAV.
    const rate = Number((mime.match(/rate=(\d+)/) || [])[1]) || 24000;
    const wav = pcmToWav(Buffer.from(part.inlineData.data, "base64"), rate);
    return { audio: wav.toString("base64"), mimeType: "audio/wav", model };
  }
  throw sawLimit
    ? new SpeechError("The Gemini voice has reached its free limit for now.", { code: "limit" })
    : new SpeechError("The Gemini voice isn't available right now.");
}
