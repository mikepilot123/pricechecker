// Short conversation names: a few words about the topic, never the whole
// question. The AI suggests one alongside the first answer (lib/orin/agent.js);
// shortTitle() is the instant fallback and tidies older, long titles.

const LEADING_FILLER = [
  /^(hey|hi|hello|ok|okay|so|um|uh)\b[\s,!.]*/i,
  /^sorin\b[\s,!.:]*/i,
  /^(can|could|would|will) you\s+(please\s+)?/i,
  /^please\s+/i,
  /^(tell|show|give|get) (me|us)\s+(about\s+)?/i,
  /^i('d| would)? (want|need|like) to (know|see|check)\s+(about\s+)?/i,
  /^(let me know|find out|i want|i need)\s+/i,
];
const TRAILING_SMALL_WORDS = /\s+(the|a|an|of|to|and|or|for|in|on|at|with|about|from|by|is|are|was|were|this|that|my|our)$/i;
const MAX_WORDS = 5;
const MAX_CHARS = 40;

function tidy(text) {
  let t = String(text || "").replace(/[*_`#>"“”]/g, "").replace(/\s+/g, " ").trim();
  t = t.replace(/[\s.?!:;,–—-]+$/, "");
  while (TRAILING_SMALL_WORDS.test(t)) t = t.replace(TRAILING_SMALL_WORDS, "");
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : "";
}

function clip(text) {
  const words = text.split(" ").slice(0, MAX_WORDS);
  let out = words.join(" ");
  while (out.length > MAX_CHARS && words.length > 1) { words.pop(); out = words.join(" "); }
  return out.slice(0, MAX_CHARS);
}

/** A few words from the question itself: filler dropped, first sentence only. */
export function shortTitle(question) {
  let t = String(question || "").split(/(?<=[.?!])\s|\n/)[0] || "";
  t = t.replace(/\s+/g, " ").trim();
  for (let i = 0; i < 3; i++) for (const re of LEADING_FILLER) t = t.replace(re, "");
  const title = tidy(clip(tidy(t)));
  return title || "New conversation";
}

/** Cleans a title the AI suggested; "" if it isn't usable. */
export function cleanSuggestedTitle(raw) {
  const line = String(raw || "").split("\n").map((l) => l.trim()).find(Boolean) || "";
  const t = tidy(line.replace(/^title\s*:\s*/i, ""));
  if (!t || t.split(" ").length > 7 || t.length > 60) return "";
  return tidy(clip(t));
}

export const TITLE_PROMPT = (question) => `Write a short title of 2 to 5 words for a conversation that starts with this question to a phone repair shop's business assistant. Name the topic, like "Phones waiting for parts" or "October profit". Reply with the title only — no quotes and no full stop.

Question: ${String(question || "").slice(0, 500)}`;
