// Small, dependency-free text helpers for Customer Intelligence: Trinidad and
// Tobago phone numbers, redaction before anything reaches an AI model, and
// recognising devices, repairs and amounts in customer conversations.

/**
 * Canonical phone digits for matching. Trinidad and Tobago numbers become
 * 1868XXXXXXX however they were typed: "355-1234" (7 digits), "868 355 1234",
 * "+1 (868) 355-1234", "001868…". Other countries keep their digits.
 * Returns "" when there aren't enough digits to be a phone number.
 */
export function canonicalPhone(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.startsWith("011")) d = d.slice(3);
  else if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 7) return "1868" + d;
  if (d.length === 10 && d.startsWith("868")) return "1" + d;
  if (d.length < 7) return "";
  return d;
}

/** "+1 868-355-1234" for display; others as "+digits". */
export function formatPhone(canonical) {
  const d = String(canonical || "");
  if (/^1868\d{7}$/.test(d)) return `+1 868-${d.slice(4, 7)}-${d.slice(7)}`;
  return d ? "+" + d : "";
}

const LUHN = (digits) => {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let n = Number(digits[digits.length - 1 - i]);
    if (i % 2) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
};

/**
 * Removes things that must never reach an AI model: device passcodes and
 * PINs, passwords, one-time codes, card numbers, bank account numbers, and
 * email addresses. Phone numbers are masked to their last 4 digits.
 * The original message is kept as received; this is only for AI input.
 */
export function redactSensitive(text) {
  let t = String(text || "");
  t = t.replace(/\b(?:\d[ -]?){13,19}\b/g, (m) => (LUHN(m.replace(/\D/g, "")) ? "[card number removed]" : m));
  t = t.replace(/\b((?:pass(?:word|code|cod)?|pwd|pin(?: ?code)?|unlock(?: code| pattern)?|screen ?lock|lock ?code|apple ?id password|icloud password)\s*(?:is|=|:|-)?\s*)(\S{3,})/gi, "$1[removed]");
  t = t.replace(/\b((?:otp|verification|security|one[- ]time|auth(?:entication)?|confirmation)\s*(?:code|pin)?\s*(?:is|=|:)?\s*)(\d{4,8})\b/gi, "$1[removed]");
  t = t.replace(/\b((?:account|acct|a\/c|routing|iban|swift)\s*(?:no\.?|number|#)?\s*(?:is|=|:)?\s*)([\dA-Z][\d A-Z-]{5,30}\d)\b/gi, "$1[removed]");
  t = t.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email removed]");
  t = t.replace(/(\+?\d[\d ()-]{6,}\d)/g, (m) => {
    const d = m.replace(/\D/g, "");
    return d.length >= 7 && d.length <= 15 ? `[phone …${d.slice(-4)}]` : m;
  });
  return t;
}

// ---- Recognising what a conversation is about ----------------------------------
const DEVICE_PATTERNS = [
  /\biphone\s?(?:se|x[rs]?|\d{1,2})(?:\s?(?:pro\s?max|pro|plus|max|mini|e))?\b/i,
  /\bipad(?:\s?(?:pro|air|mini))?(?:\s?\d{1,2}(?:th|rd|nd)?(?: gen)?)?\b/i,
  /\b(?:samsung\s)?galaxy\s?(?:s\d{1,2}(?:\s?(?:ultra|plus|\+|fe))?|[amz]\d{1,3}|note\s?\d{1,2}|z\s?(?:fold|flip)\s?\d?)\b/i,
  /\bsamsung\s?[asmz]\d{1,3}\b/i,
  /\b(?:google\s)?pixel\s?\d{1,2}a?(?:\s?(?:pro|xl))?\b/i,
  /\b(?:redmi(?:\snote)?|xiaomi|poco)\s?\w{1,6}\b/i,
  /\bmoto(?:rola)?\s?(?:g|e|edge)\s?\w{0,6}\b/i,
  /\b(?:huawei|oppo|vivo|tecno|infinix|alcatel|nokia|oneplus)\s?\w{0,8}\b/i,
  /\b(?:macbook(?:\s?(?:pro|air))?|imac|apple watch(?: series \d+)?|airpods(?: pro)?)\b/i,
  /\b(?:ps[345]|playstation\s?[345]|xbox(?: one| series [xs])?|nintendo switch|switch lite)\b/i,
  /\b(?:laptop|tablet|smart ?watch)\b/i,
];

export const REPAIR_TYPES = [
  ["Screen", /\b(screen|display|lcd|oled|glass|cracked|touch)\b/i],
  ["Battery", /\b(battery|batt|draining|won'?t hold charge|swollen)\b/i],
  ["Charging port", /\b(charging port|charge port|won'?t charge|not charging|charger port|usb port)\b/i],
  ["Back glass", /\b(back glass|back cover|back panel)\b/i],
  ["Camera", /\bcamera\b/i],
  ["Water damage", /\b(water|wet|liquid|dropped in)\b/i],
  ["Speaker / mic", /\b(speaker|microphone|\bmic\b|earpiece|can'?t hear|no sound)\b/i],
  ["Software", /\b(software|update|stuck on logo|boot ?loop|frp|google lock|icloud|reset|virus)\b/i],
  ["Not powering on", /\b(won'?t (?:turn|power) on|dead|no power|not turning on)\b/i],
  ["Buttons", /\b(power button|volume button|home button)\b/i],
  ["Motherboard", /\b(motherboard|board|ic|short)\b/i],
  ["Data recovery", /\b(data recovery|recover (?:my )?(?:photos|data)|backup)\b/i],
  ["Accessories", /\b(case|screen protector|tempered|charger|cable|earphones|headphones|power bank)\b/i],
];

const BRAND_CASE = [[/^iphone/i, "iPhone"], [/^ipad/i, "iPad"], [/^imac/i, "iMac"], [/^macbook/i, "MacBook"], [/^airpods/i, "AirPods"], [/^ps(\d)/i, "PS$1"], [/^playstation/i, "PlayStation"], [/^xbox/i, "Xbox"], [/^oneplus/i, "OnePlus"], [/^frp/i, "FRP"]];
/** "iphone 13 PRO max" → "iPhone 13 Pro Max": one spelling per model, so counts add up. */
export function tidyDevice(raw) {
  return String(raw || "").replace(/\s+/g, " ").trim().split(" ").map((w, i) => {
    for (const [re, to] of BRAND_CASE) if (re.test(w)) return w.replace(re, to);
    if (/^\d/.test(w)) return w.toLowerCase();
    if (/^[a-z]\d+$/i.test(w)) return w.toUpperCase();
    return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  }).join(" ");
}

export function findDevice(text) {
  const t = String(text || "");
  for (const re of DEVICE_PATTERNS) {
    const m = t.match(re);
    if (m) return tidyDevice(m[0]);
  }
  return "";
}

export function findRepairType(text) {
  const t = String(text || "");
  for (const [label, re] of REPAIR_TYPES) if (re.test(t)) return label;
  return "";
}

/** TT$ amounts a message states ("$450", "TT$1,200", "450 dollars", "450tt"). */
export function findAmounts(text) {
  const t = String(text || "");
  const out = [];
  const re = /(?:TT\$|TTD\s?|\$)\s?(\d{1,3}(?:,\d{3})+|\d{2,6})(?:\.(\d{2}))?|\b(\d{2,6})(?:\.(\d{2}))?\s?(?:tt\b|ttd\b|dollars\b|\$)/gi;
  let m;
  while ((m = re.exec(t))) {
    const whole = (m[1] || m[3] || "").replace(/,/g, "");
    const value = Number(whole + "." + (m[2] || m[4] || "00"));
    if (value >= 20 && value <= 100000) out.push(value);
  }
  return out;
}

const ACK_WORD = "(?:ok(?:ay)?|k|kk|thanks?|thank you(?: so much| very much)?|thx|ty|cool|alright|all right|great|perfect|noted|sure|yes|yeah|no|nice|awesome|will do|got it|sounds good|good|appreciate it|blessings|👍|🙏|❤️|😊|🙂|👌|🙌)";
const SHORT_ACK = new RegExp(`^\\s*${ACK_WORD}(?:[\\s,!.]+${ACK_WORD})*[\\s!.]*$`, "i");
/** A message that doesn't need a reply ("ok", "thanks", 👍). */
export const isAcknowledgement = (text) => SHORT_ACK.test(String(text || ""));
