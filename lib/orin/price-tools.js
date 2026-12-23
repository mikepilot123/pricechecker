// Sorin's tools for organising the Prices tab: categories (a model's brand — the
// buttons across the top), device names, repair option names, removals and saved
// searches. Changing or adding a price itself is in change-tools.js. Every change
// saves straight away and can be undone.
import { z } from "zod";
import {
  deleteCommonSearch, deletePriceModel, listCommonSearches, listShopPrices, priceCategoryKey, priceModelKey,
  renameCommonSearch, renamePriceModel, renamePriceOptions, saveCommonSearch, savePriceModels, setPriceCategory,
} from "../prices.js";
import { shopRepairType } from "./catalog-pricing.js";
import { deviceNamed, modelLabel, repairLabel } from "./price-labels.js";
import { signUndo } from "./undo.js";

const name = (max) => z.string().trim().min(1).max(max);
const category = name(40);
const model = name(100).describe("The exact device name from price_lookup or price_categories.");
const plural = (n) => `${n} device${n === 1 ? "" : "s"}`;
const listSome = (names, max = 60) => (names.length > max ? [...names.slice(0, max), `…and ${names.length - max} more`] : names);

/** The live categories: Map of exact spelling → its device names. */
function categoriesOf(rows) {
  const out = new Map();
  for (const row of rows) out.set(row.brand, [...(out.get(row.brand) || []), row.name]);
  return out;
}

export const PRICE_CATEGORIES = {
  name: "price_categories",
  description: "The Prices tab's device categories (its filter buttons), with how many devices each holds and any that are the same name spelled differently. Pass categories to list every device in them. Use before merging, renaming or moving.",
  input_schema: { type: "object", properties: { categories: { type: "array", items: { type: "string" }, maxItems: 10 } }, additionalProperties: false },
  zod: z.strictObject({ categories: z.array(category).max(10).optional() }),
  access: {},
  async run({ categories }) {
    const all = categoriesOf(await listShopPrices());
    const wanted = categories?.length ? new Set(categories.map(priceCategoryKey)) : null;
    const spellings = new Map();
    for (const label of all.keys()) spellings.set(priceCategoryKey(label), [...(spellings.get(priceCategoryKey(label)) || []), label]);
    return {
      categories: [...all].filter(([label]) => !wanted || wanted.has(priceCategoryKey(label)))
        .map(([label, names]) => ({ category: label, count: names.length, devices: wanted ? names : listSome(names, 5) })),
      sameNameSpelledDifferently: [...spellings.values()].filter((labels) => labels.length > 1),
    };
  },
};

const mergeInput = z.strictObject({
  categories: z.array(category).min(1).max(20).describe("The categories to merge, as price_categories lists them. One category here renames it."),
  into: category.describe("The one category they all become, e.g. Apple Watch."),
});
const moveInput = z.strictObject({ models: z.array(model).min(1).max(200), category: category.describe("The category to file them under; a new name makes a new category.") });
const renameModelInput = z.strictObject({ model, newName: name(100).describe("The new device name exactly as the person gave it.") });
const renameOptionInput = z.strictObject({
  repairType: name(80).describe("The repair option as listed, e.g. Screen Replacment."),
  newName: name(80).describe("Its new name."),
  model: model.optional().describe("Only this device. Leave out both this and category for every device that has the option."),
  category: category.optional().describe("Only devices in this category."),
});
const removeInput = z.strictObject({
  model,
  repairType: name(80).optional().describe("The one repair price to take off."),
  wholeDevice: z.boolean().optional().describe("true only when they asked to remove the device itself, with all its prices."),
}).refine((v) => !!v.repairType !== (v.wholeDevice === true), "Give either repairType or wholeDevice: true, not both.");
const searchInput = z.strictObject({
  action: z.enum(["add", "rename", "remove"]),
  search: name(120).describe("The search text (or, for rename and remove, the name it shows)."),
  label: name(80).optional().describe("The name to show for it."),
});

export function priceListTools({ tool, sameKey }) {
  /** Files `rows` under `into`; the result lists what moved and carries the Undo. */
  async function refile(rows, into, label, ctx) {
    const moving = rows.filter((row) => row.brand !== into);
    if (!moving.length) return { category: into, moved: 0, unchanged: true };
    const previous = [...categoriesOf(moving)];
    await setPriceCategory(moving.map((row) => row.name), into);
    return {
      category: into, moved: moving.length, from: previous.map(([from, names]) => ({ category: from, count: names.length, devices: listSome(names) })),
      undo: signUndo({ type: "priceCategory", perm: "organizePrices", label, data: { into, previous } }, ctx),
    };
  }
  const missingModel = (wanted) => ({ error: `There's no "${wanted}" on the Prices tab. Use price_lookup or price_categories for the exact name.` });

  return [
    tool("merge_price_categories", "organizePrices", "Merge categories on the Prices tab into one (or rename one), when asked: every device in them is filed under the new name and the old categories disappear. Prices don't change. Different capitals count as the same category. Moves everything in them: use move_price_models instead when only some devices belong.", mergeInput, async (input, ctx) => {
      const rows = await listShopPrices();
      const listed = new Set(rows.map((row) => priceCategoryKey(row.brand)));
      const missing = input.categories.filter((c) => !listed.has(priceCategoryKey(c)));
      if (missing.length) return { error: `There's no ${missing.map((c) => `"${c}"`).join(" or ")} category. The categories are: ${[...categoriesOf(rows).keys()].join(", ")}.` };
      const into = repairLabel(input.into);
      const keys = new Set([...input.categories, into].map(priceCategoryKey));
      return refile(rows.filter((row) => keys.has(priceCategoryKey(row.brand))), into, `Split the ${into} category back up`, ctx);
    }),
    tool("move_price_models", "organizePrices", "Move particular devices to another category on the Prices tab, when asked. Prices don't change.", moveInput, async (input, ctx) => {
      const rows = await listShopPrices();
      const byKey = new Map(rows.map((row) => [priceModelKey(row.name), row]));
      const missing = input.models.filter((m) => !byKey.has(priceModelKey(m)));
      if (missing.length) return missingModel(missing.slice(0, 10).join('", "'));
      const existing = rows.find((row) => priceCategoryKey(row.brand) === priceCategoryKey(input.category))?.brand;
      const chosen = [...new Set(input.models.map((m) => byKey.get(priceModelKey(m))))];
      return refile(chosen, existing || repairLabel(input.category), `Move ${chosen.length === 1 ? chosen[0].name : plural(chosen.length)} back`, ctx);
    }),
    tool("rename_price_model", "organizePrices", "Rename a device on the Prices tab, when asked, keeping its prices and category.", renameModelInput, async (input, ctx) => {
      const rows = await listShopPrices();
      const row = rows.find((r) => sameKey(r.name, input.model));
      if (!row) return missingModel(input.model);
      const newName = modelLabel(input.newName);
      if (row.name === newName) return { model: row.name, unchanged: true };
      const taken = !sameKey(row.name, newName) && rows.find((r) => sameKey(r.name, newName));
      if (taken) return { error: `${taken.name} is already on the Prices tab, so ${row.name} can't take that name.` };
      if (row.fromSheet && sameKey(row.name, newName)) return { error: `${row.name} comes from the published Google Sheet, so a change of capitals has to be made there.` };
      await renamePriceModel(row, newName);
      return { renamed: true, previous: row.name, model: newName, undo: signUndo({ type: "priceModelRenamed", perm: "organizePrices", label: `Rename ${newName} back to ${row.name}`, data: { from: row.name, to: newName } }, ctx) };
    }),
    tool("rename_price_option", "organizePrices", "Rename a repair option on the Prices tab, when asked (a typo, or two names for one repair): on one device, one category, or every device that has it. Each price is kept. Devices that already have a price under the new name are left alone and listed.", renameOptionInput, async (input, ctx) => {
      const rows = (await listShopPrices()).filter((row) => (!input.model || sameKey(row.name, input.model)) && (!input.category || priceCategoryKey(row.brand) === priceCategoryKey(input.category)));
      if (!rows.length) return input.model ? missingModel(input.model) : { error: `There's no "${input.category}" category on the Prices tab.` };
      const to = repairLabel(input.newName);
      const changes = [];
      const skipped = [];
      let found = false;
      for (const row of rows) {
        const matches = row.prices.filter((p) => sameKey(p.type, input.repairType));
        if (matches.length) found = true;
        const old = matches.filter((p) => p.type !== to);
        if (!old.length) continue;
        // Two prices can't share one name, and picking between them isn't Sorin's call.
        if (old.length > 1 || row.prices.some((p) => p.type === to || (sameKey(p.type, to) && p !== old[0]))) skipped.push(row.name);
        else changes.push({ name: row.name, brand: row.brand, from: old[0].type, to, value: old[0].value });
      }
      if (!found) return { error: `No "${input.repairType}" price found there. Use price_lookup for the exact option name.` };
      if (!changes.length) return { repairType: to, renamedOn: 0, unchanged: true, ...(skipped.length ? { alreadyHaveBoth: listSome(skipped) } : {}) };
      await renamePriceOptions(changes);
      const previous = new Map();
      for (const c of changes) previous.set(c.from, [...(previous.get(c.from) || []), c.name]);
      return {
        previous: [...previous.keys()], repairType: to, renamedOn: changes.length, devices: listSome(changes.map((c) => c.name)),
        ...(skipped.length ? { alreadyHaveBoth: listSome(skipped) } : {}),
        undo: signUndo({ type: "priceOptionRenamed", perm: "organizePrices", label: `Rename ${to} back to ${[...previous.keys()].join(" / ")}`, data: { to, previous: [...previous] } }, ctx),
      };
    }),
    tool("remove_price", "removePrices", "Take one repair price off a device, or remove a whole device from the Prices tab, only when asked to remove or delete it. Say what was removed.", removeInput, async (input, ctx) => {
      const row = (await listShopPrices()).find((r) => sameKey(r.name, input.model));
      if (!row) return missingModel(input.model);
      if (!deviceNamed(row.name, ctx.requestText)) return { error: `The person didn't name "${row.name}". Ask them whether that's the one to remove.` };
      if (input.wholeDevice) {
        await deletePriceModel({ name: row.name });
        return { removed: true, model: row.name, prices: row.prices, undo: signUndo({ type: "priceModelRemoved", perm: "removePrices", label: `Put ${row.name} back`, data: { model: row.name } }, ctx) };
      }
      const entry = row.prices.find((p) => sameKey(p.type, shopRepairType(row.name, input.repairType)));
      if (!entry) return { error: `${row.name} has no "${input.repairType}" price. Its options: ${row.prices.map((p) => p.type).join(", ") || "none"}.` };
      await savePriceModels({ models: [{ name: row.name, brand: row.brand, entries: [{ type: entry.type, value: "" }] }] });
      return { removed: true, model: row.name, repairType: entry.type, previous: entry.value, undo: signUndo({ type: "price", perm: "removePrices", label: `Put the ${row.name} ${entry.type} price back to ${entry.value}`, data: { model: row.name, brand: row.brand, type: entry.type, previous: entry.value } }, ctx) };
    }),
    tool("edit_saved_search", "organizePrices", "Add, rename or remove one of the saved searches shown on the Prices tab, when asked.", searchInput, async (input, ctx) => {
      const saved = await listCommonSearches();
      const found = saved.find((s) => sameKey(s.query, input.search)) || saved.find((s) => sameKey(s.label, input.search));
      if (input.action === "add") {
        if (found) return { error: `"${found.label}" is already a saved search.` };
        await saveCommonSearch({ query: input.search, label: input.label });
      } else {
        if (!found) return { error: `There's no saved search "${input.search}". Saved searches: ${saved.slice(0, 20).map((s) => s.label).join(", ") || "none"}.` };
        if (input.action === "remove") await deleteCommonSearch({ id: found.id });
        else if (!input.label) return { error: "Say what the saved search should be called." };
        else await renameCommonSearch({ id: found.id, label: input.label });
      }
      const query = found?.query || input.search;
      return {
        saved: true, action: input.action, search: query, ...(input.label ? { label: input.label } : {}),
        undo: signUndo({ type: "priceSearch", perm: "organizePrices", label: `Undo the saved search change (${query})`, data: { action: input.action, query, label: found && found.label !== found.query ? found.label : "" } }, ctx),
      };
    }),
  ];
}
