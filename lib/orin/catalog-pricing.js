import { listShopPrices, priceModelKey } from "../prices.js";

const tokens = (value) => String(value || "").toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
const hasAll = (available, requested) => requested.every((word) => available.includes(word));
const queryWords = new Set(["check", "for", "the", "price", "prices", "cost", "costs", "of", "a", "an", "repair", "repairs", "replacement"]);

// Shop terms. On an Apple Watch, a "crown replacement" is always the entire housing
// replaced, so it is looked up (and priced, and written up) as the housing.
const NOT_APPLE_WATCH = new Set(["galaxy", "samsung", "garmin", "fitbit", "pixel", "huawei", "amazfit"]);
export function isAppleWatch(model) {
  const words = tokens(model);
  return words.includes("iwatch") || (words.includes("watch") && !words.some((w) => NOT_APPLE_WATCH.has(w)));
}
/** "crown" on an Apple Watch means "housing": the repair words to search the Prices tab with. */
export function shopRepairTerms(model, repair) {
  const words = tokens(repair);
  if (!isAppleWatch(model) || !words.includes("crown")) return { words, crownIsHousing: false };
  return { words: [...new Set(words.map((w) => (w === "crown" || w === "crowns" ? "housing" : w)))], crownIsHousing: true };
}

/** A repair option name with the shop's terms applied: "Crown Replacement" on an Apple Watch → "Housing Replacement". */
export function shopRepairType(model, repairType) {
  if (!isAppleWatch(model)) return repairType;
  return String(repairType || "").replace(/\bcrowns?\b/gi, (w) => (w === w.toUpperCase() && w.length > 1 ? "HOUSING" : w[0] === w[0].toLowerCase() ? "housing" : "Housing"));
}

export async function lookupShopPrice({ model, repair }) {
  const catalog = await listShopPrices();
  const query = tokens(model).filter((word) => !queryWords.has(word));
  const { words: shopWords, crownIsHousing } = shopRepairTerms(model, repair);
  const repairQuery = shopWords.filter((word) => !queryWords.has(word));
  if (!query.length) return { matches: [], more: 0, currency: "TTD" };
  const candidates = [];
  for (const row of catalog) {
    const identity = tokens(`${row.brand} ${row.name}`);
    const repairWords = query.filter((word) => !identity.includes(word));
    const requested = [...repairQuery, ...repairWords];
    const prices = row.prices.filter((price) => hasAll(tokens(price.type), requested));

    // Require at least a model-specific word, so a repair-only search cannot
    // look like a precise result for dozens of unrelated devices.
    if (!query.some((word) => identity.includes(word) && word !== row.brand.toLowerCase())) continue;
    const name = tokens(row.name);
    const modelWords = query.filter((word) => !repairWords.includes(word));
    const exact = hasAll(modelWords, name) && hasAll(name, modelWords) ? name.length : 0;
    candidates.push({ exact, model: row.name, brand: row.brand, prices });
  }
  const bestMatch = Math.max(0, ...candidates.map((row) => row.exact));
  const selected = candidates.filter((row) => row.exact >= bestMatch && row.prices.length);
  return {
    source: "Prices tab", currency: "TTD", more: Math.max(0, selected.length - 6),
    ...(crownIsHousing ? { shopTerm: "On an Apple Watch a crown replacement means replacing the entire housing, so these are the housing options. Say so when you give the price." } : {}),
    matches: selected.slice(0, 6).map(({ model, brand, prices }) => ({ model, brand, prices })),
    // Only similar devices came back (iPad 10.2 for "iPad 10"): say so, so a new price
    // goes on the device that was asked about rather than one of these.
    ...(!bestMatch && selected.length ? { exactModelListed: false, note: `None of these is "${model}" itself — they're other models. A price for ${model} goes under ${model} (create_price), not on one of these.` } : {}),
  };
}

export async function invoiceCatalogLines(lines) {
  const catalog = await listShopPrices();
  return lines.map(({ model, repairType: asked, qty }) => {
    const repairType = shopRepairType(model, asked);
    const row = catalog.find(({ name }) => priceModelKey(name) === priceModelKey(model));
    const matches = row?.prices.filter(({ type }) => priceModelKey(type) === priceModelKey(repairType)) || [];
    const raw = matches[0]?.value;
    // Ranges, optional surcharges, "from" prices, and non-numeric notes
    // cannot establish a single invoice rate.
    if (matches.length !== 1 || !/^(?:TT\$\s*|\$\s*)?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/i.test(raw || "")) {
      throw new Error(`The Prices tab has no single amount for ${model} – ${repairType}. Choose a listed option or provide the exact rate.`);
    }
    const rate = Number(raw.replace(/[^\d.]/g, ""));
    if (!Number.isFinite(rate) || rate > 99999999) throw new Error("The listed price is outside the invoice range.");
    return { description: `${row.name} – ${matches[0].type}`, qty, rate };
  });
}
