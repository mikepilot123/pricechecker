// --- Data source: published Google Sheet tabs (CSV) -------------------------
const SHEET_BASE =
  "https://docs.google.com/spreadsheets/d/e/2PACX-1vTRAjtrKggslKZ32dsGE9GpRizu7qJOMJscTZg04MVDwssg199lNXRClV692KeUdTtkveaM8yiBrThu/pub";

export const TABS = [
  { key: "apple", gid: "0", label: "iPhones" },
  { key: "techno", gid: "1021598529", label: "Techno" },
  { key: "samsung", gid: "1256027568", label: "Samsung" },
];

// Section labels in the sheet that are dividers, not real models.
const SECTION_RE = /(series|^table\d*$)/i;

// --- CSV parsing ------------------------------------------------------------
// Robust CSV -> array of rows (handles quoted fields, commas, newlines).
function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else {
      if (c === '"') inQuotes = true;
      else if (c === ",") { row.push(field); field = ""; }
      else if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
      else if (c === "\r") { /* ignore */ }
      else field += c;
    }
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// --- Turn a tab's rows into model objects -----------------------------------
export function rowsToModels(rows, tabKey) {
  const out = [];
  const banner = [];

  // A sheet tab can contain more than one table. For example, the iPhone
  // table uses "Incell Screen", while the iPad table below it uses
  // "Front Glass". Each "Model" row starts a new table with its own headers.
  const headerIndexes = rows
    .map((row, index) => ((row[0] || "").trim().toLowerCase() === "model" ? index : -1))
    .filter((index) => index !== -1);
  if (!headerIndexes.length) return { models: out, banner };

  // Capture any info text above the first table header (skip the title row).
  for (let i = 0; i < headerIndexes[0]; i++) {
    const cell = (rows[i][0] || "").trim();
    if (cell && i > 0 && !SECTION_RE.test(cell)) banner.push(cell);
  }

  for (let t = 0; t < headerIndexes.length; t++) {
    const headerIdx = headerIndexes[t];
    const endIdx = headerIndexes[t + 1] || rows.length;
    const header = rows[headerIdx].map((h) => (h || "").trim());
    const repairCols = [];
    for (let c = 1; c < header.length; c++) {
      const name = header[c];
      if (name && name.toLowerCase() !== "pricing structure") {
        repairCols.push({ idx: c, name });
      }
    }

    for (let r = headerIdx + 1; r < endIdx; r++) {
      const cells = rows[r];
      const model = (cells[0] || "").trim();
      if (!model) continue;                 // blank separator
      if (SECTION_RE.test(model)) continue; // "S Series", "Table1", etc.

      const prices = [];
      let min = Infinity;
      for (const col of repairCols) {
        const raw = (cells[col.idx] || "").trim();
        if (!raw || raw.toUpperCase() === "N/A") continue;
        prices.push({ type: col.name, value: raw });
        const num = parseFloat(raw.replace(/[^0-9.]/g, ""));
        if (!isNaN(num) && num < min) min = num;
      }

      out.push({
        name: model,
        brand: deriveBrand(model, tabKey),
        prices,
        minPrice: min === Infinity ? null : min,
      });
    }
  }
  return { models: out, banner };
}

export function deriveBrand(name, tabKey) {
  const n = name.toLowerCase();
  if (n.startsWith("ipad")) return "iPad";
  if (n.startsWith("iphone")) return "iPhone";
  if (n.startsWith("apple watch") || n.startsWith("iwatch")) return "Apple Watch";
  if (n.startsWith("pixel")) return "Pixel";
  if (tabKey === "techno" || n.startsWith("techno") || n.startsWith("tecno")) return "Techno";
  if (tabKey === "samsung" || n.startsWith("samsung")) return "Samsung";
  return "Other";
}

// --- Price catalog overlay --------------------------------------------------
/** Matching key between a sheet row and a catalog row. */
export function priceModelKey(name) {
  return String(name || "").trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Sheet rows are the base; catalog rows override a matching model's repair
 * types, add new ones, or (via `deleted`) hide the model entirely. A catalog
 * model the sheet has never heard of is appended.
 *
 * An override value of "" means "clear this price" — the only way to retract a
 * sheet cell from the app, since the CSV would otherwise re-add it every sync.
 */
export function mergePriceOverrides(sheetModels, overrides) {
  const byKey = new Map();
  const order = [];

  for (const model of sheetModels) {
    const key = priceModelKey(model.name);
    const existing = byKey.get(key);
    if (existing) {
      // Same model listed twice across tabs — fold the price lists together
      // rather than rendering two cards that override identically.
      for (const price of model.prices) {
        if (!existing.prices.some((p) => p.type === price.type)) existing.prices.push({ ...price });
      }
      continue;
    }
    byKey.set(key, { name: model.name, brand: model.brand, prices: model.prices.map((p) => ({ ...p })), fromSheet: true, edited: false });
    order.push(key);
  }

  for (const override of overrides || []) {
    const key = override.key || priceModelKey(override.name);
    if (!key) continue;
    if (override.deleted) {
      byKey.delete(key);
      continue;
    }
    let target = byKey.get(key);
    if (!target) {
      target = { name: override.name, brand: override.brand || deriveBrand(override.name, ""), prices: [], fromSheet: false, edited: true };
      byKey.set(key, target);
      order.push(key);
    } else {
      target.edited = true;
      if (override.brand) target.brand = override.brand;
    }
    for (const entry of override.entries || []) {
      const value = String(entry.value == null ? "" : entry.value).trim();
      const idx = target.prices.findIndex((p) => p.type === entry.type);
      if (!value) {
        if (idx >= 0) target.prices.splice(idx, 1);
        continue;
      }
      if (idx >= 0) target.prices[idx].value = value;
      else target.prices.push({ type: entry.type, value });
    }
  }

  return order
    .filter((key) => byKey.has(key))
    .map((key) => {
      const model = byKey.get(key);
      let min = Infinity;
      for (const price of model.prices) {
        const num = parseFloat(String(price.value).replace(/[^0-9.]/g, ""));
        if (!isNaN(num) && num < min) min = num;
      }
      return {
        name: model.name,
        brand: model.brand,
        prices: model.prices,
        minPrice: min === Infinity ? null : min,
        fromSheet: model.fromSheet,
        edited: model.edited,
      };
    });
}

// --- Fetch ------------------------------------------------------------------
export async function fetchTab(tab, { signal } = {}) {
  const url = `${SHEET_BASE}?gid=${tab.gid}&single=true&output=csv&_=${Date.now()}`;
  const res = await fetch(url, { cache: "no-store", signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseCSV(await res.text());
}
