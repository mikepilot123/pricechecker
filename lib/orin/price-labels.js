// How Sorin writes names on the Prices tab, and how it checks that a price goes on
// the device the person named.
//
// Repair options read as capitalised words with spaces, like the rest of the tab
// ("Battery Replacement", "LCD Replacement", "OLED Screen"): never ALL CAPS and
// never all lower case. Model names keep the case they're given, unless they're
// shouted ("IPAD 10" → "iPad 10"), and Apple product words are spelled Apple's way.

// Kept in capitals wherever they appear.
const ACRONYMS = new Set(["LCD", "OLED", "AMOLED", "LED", "USB", "SIM", "NFC", "IC", "OCA", "HDMI", "SSD", "HDD", "RAM", "CPU", "GPU",
  "TV", "AC", "DC", "PC", "FRP", "MDM", "LTE", "GPS", "ID", "IR", "OS", "UI", "BGA", "PCB", "SD", "TPU", "UV", "HD", "FHD", "QHD",
  "XR", "XS", "SE", "FE", "GT", "3G", "4G", "5G", "TT", "TTD", "USA", "UK", "EU"]);
// Spelled the maker's way.
const SPECIAL = new Map(Object.entries({
  iphone: "iPhone", ipad: "iPad", ipod: "iPod", imac: "iMac", macbook: "MacBook", airpods: "AirPods", airpod: "AirPod",
  ios: "iOS", esim: "eSIM", "wi-fi": "Wi-Fi", wifi: "Wi-Fi", magsafe: "MagSafe", truetone: "True Tone", faceid: "Face ID",
}));
// Lower case inside a name ("Screen and Frame").
const SMALL = new Set(["and", "or", "of", "with", "for", "to", "the", "a", "an", "in", "on", "&"]);

const lettersOf = (w) => w.replace(/[^A-Za-z]/g, "");
const shouted = (w) => lettersOf(w).length >= 2 && w === w.toUpperCase() && w !== w.toLowerCase();
const capitalise = (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();

function word(w, first, { keepMixed }) {
  if (w.includes("-") && !SPECIAL.has(w.toLowerCase())) return w.split("-").map((part, i) => word(part, first && i === 0, { keepMixed })).join("-");
  const lower = w.toLowerCase();
  if (SPECIAL.has(lower)) return SPECIAL.get(lower);
  if (ACRONYMS.has(w.toUpperCase())) return w.toUpperCase();
  if (/\d/.test(w)) return /^\d+(st|nd|rd|th)$/i.test(w) ? lower : w; // "10TH" → "10th"; "A15", "S24" stay
  if (!first && SMALL.has(lower)) return lower;
  if (w === lower || shouted(w) || !keepMixed) return capitalise(w);
  return w; // already mixed case, e.g. "MagSafe"
}

/** A repair option as the Prices tab writes it: "BATTERY REPLACEMENT" / "battery replacement" → "Battery Replacement". */
export function repairLabel(text) {
  const words = String(text || "").trim().replace(/\s+/g, " ").split(" ").filter(Boolean);
  return words.map((w, i) => word(w, i === 0, { keepMixed: true })).join(" ");
}

/** A model name: left as given unless it's shouted or misses Apple's spelling ("IPAD 10", "ipad 10" → "iPad 10"). */
export function modelLabel(text) {
  const name = String(text || "").trim().replace(/\s+/g, " ");
  const whole = shouted(name);
  return name.split(" ").filter(Boolean).map((w, i) => {
    const lower = w.toLowerCase();
    if (SPECIAL.has(lower)) return SPECIAL.get(lower);
    return whole ? word(w, i === 0, { keepMixed: true }) : w;
  }).join(" ");
}

/**
 * The brand a new model is filed under on the Prices tab, the way the tab itself
 * sorts models (assets/price-catalog.js deriveBrand): an iPad under "iPad" even
 * when the person says "Apple", so it sits with the other iPads.
 */
export function brandFor(name, given = "") {
  const n = String(name || "").trim().toLowerCase();
  if (n.startsWith("ipad")) return "iPad";
  if (n.startsWith("iphone")) return "iPhone";
  // Every Apple Watch goes in the one category, even when they just say "Apple".
  if (/^(apple watch|iwatch)\b/.test(n) || (/\bwatch\b/.test(n) && /^apple\b/i.test(String(given || "").trim()))) return "Apple Watch";
  if (n.startsWith("pixel")) return "Pixel";
  if (n.startsWith("samsung") || n.startsWith("galaxy")) return "Samsung";
  if (n.startsWith("techno") || n.startsWith("tecno")) return "Techno";
  return repairLabel(given) || "Other";
}

// Words and numbers, split where letters meet digits ("ipad10" → ipad, 10).
const tokens = (text) => String(text || "").toLowerCase()
  .replace(/([a-z])(\d)/g, "$1 $2").replace(/(\d)([a-z])/g, "$1 $2")
  .split(/[^a-z0-9.]+/).map((t) => t.replace(/^\.+|\.+$/g, "")).filter(Boolean);

/**
 * Whether the person named this device: every word and number of the model name
 * appears in what they said (or in Sorin's last answer, for a "yes" to "Did you
 * mean …?"). "iPad 10.2" or "iPad 10th Gen" is not "iPad 10". No request text
 * (a call from outside a chat) means nothing to check against.
 */
export function deviceNamed(model, requestText) {
  if (!requestText) return true;
  const said = new Set(tokens(requestText));
  return tokens(model).every((t) => said.has(t));
}
