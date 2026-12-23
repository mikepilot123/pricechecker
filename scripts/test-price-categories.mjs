// Organising the Prices tab from Sorin (lib/orin/price-tools.js): merging the
// Apple Watch categories, moving, renaming and removing, each with its Undo —
// against PGlite and a fake published sheet, no network.
import { registerHooks } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";

const standin = new URL("./testing/neon-pglite.mjs", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(specifier === "@neondatabase/serverless" ? standin : specifier, context);
} });
process.env.DATABASE_URL = "pglite://memory";
process.env.INTAKE_PIN = "1234";

const { db } = await import("./testing/neon-pglite.mjs");
const migrations = new URL("../migrations/", import.meta.url);
const files = readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort();
await db.exec(readFileSync(new URL(files[0], migrations), "utf8"));
// The live shop's situation before this change: watches under three categories.
await db.exec(readFileSync(new URL("015_create_price_catalog.sql", migrations), "utf8"));
await db.exec(`INSERT INTO price_models (id, model_key, name, brand) VALUES
  ('PM:apple watch se', 'apple watch se', 'Apple Watch SE', 'Apple'),
  ('PM:series 7 45mm', 'series 7 45mm', 'Series 7 45mm', 'Apple'),
  ('PM:apple watch series 8', 'apple watch series 8', 'Apple Watch Series 8', 'Apple Watch'),
  ('PM:apple watch ultra', 'apple watch ultra', 'Apple Watch Ultra', 'Apple watch'),
  ('PM:macbook air test', 'macbook air test', 'MacBook Air Test', 'Apple');
  INSERT INTO price_entries (model_id, repair_type, value) VALUES ('PM:apple watch ultra', 'Battery', '600');`);

globalThis.fetch = async (url) => {
  const gid = new URL(String(url)).searchParams.get("gid");
  return new Response(gid === "0" ? "Model,OLED Screen,Battery\niPhone 13,950,450\niPhone 14,1200,500\n" : "Model,Screen\nTest other device,100\n");
};
const { ensureSchema } = await import("../lib/db.js");
await ensureSchema();

const { listShopPrices, savePriceModels, listCommonSearches } = await import("../lib/prices.js");
const { saveInventoryLink, listInventoryLinks } = await import("../lib/inventory-links.js");
const { runTool, toolsFor } = await import("../lib/orin/tools.js");
const { undoChange } = await import("../lib/orin/undo.js");
const { CHANGE_REQUEST } = await import("../lib/orin/change-tools.js");
const { deriveBrand } = await import("../assets/price-catalog.js");

const owner = { role: "owner", hidden: [], changeIntent: true, deviceId: "dev-1" };
const staff = { role: "employee", hidden: [], changeIntent: true, deviceId: "dev-2" };
const run = async (name, input, ctx = owner) => {
  const result = await runTool(name, input, ctx);
  assert.equal(result.isError, false, result.content);
  return { ...JSON.parse(result.content), token: result.undo };
};
const fails = async (name, input, pattern, ctx = owner) => {
  const result = await runTool(name, input, ctx);
  assert.equal(result.isError, true, result.content);
  assert.match(result.content, pattern);
};
const row = async (name) => (await listShopPrices()).find((m) => m.name === name);
const brands = async (...names) => Promise.all(names.map(async (n) => (await row(n))?.brand));
const value = async (name, type) => (await row(name))?.prices.find((p) => p.type === type)?.value;
const snapshot = async () => (await listShopPrices()).map((m) => [m.name, m.brand, m.prices.map((p) => `${p.type}=${p.value}`).sort()]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
const WATCHES = ["Apple Watch SE", "Series 7 45mm", "Apple Watch Series 8", "Apple Watch Ultra"];

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log("  ok  " + name); }

await test("the three Apple Watch categories become one on deploy, once; a MacBook under Apple stays", async () => {
  assert.deepEqual(await brands(...WATCHES), Array(4).fill("Apple Watch"));
  assert.deepEqual(await brands("MacBook Air Test", "iPhone 13"), ["Apple", "iPhone"]);
  assert.equal(await value("Apple Watch Ultra", "Battery"), "600");
  const saved = (await db.query("SELECT value FROM app_settings WHERE key = 'apple_watch_category_merged'")).rows[0].value;
  assert.deepEqual(saved.previous, { "Apple Watch SE": "Apple", "Series 7 45mm": "Apple", "Apple Watch Ultra": "Apple watch" });
  // A watch re-filed by hand later is left alone on the next cold start.
  await db.query("UPDATE price_models SET brand = 'Apple' WHERE name = 'Apple Watch SE'");
  const again = await import("../lib/db.js?again");
  await again.ensureSchema();
  assert.deepEqual(await brands("Apple Watch SE"), ["Apple"]);
});

await test("Sorin merges categories in any spelling, and Undo splits them exactly as they were", async () => {
  await db.query("UPDATE price_models SET brand = 'Apple watch' WHERE name = 'Apple Watch Ultra'");
  await db.query("UPDATE price_models SET brand = 'Apple' WHERE name = 'Series 7 45mm'");
  await db.query("UPDATE price_models SET deleted_at = now() WHERE name = 'MacBook Air Test'");
  const before = await snapshot();
  assert.deepEqual((await run("price_categories", {})).sameNameSpelledDifferently.map((l) => l.sort()), [["Apple Watch", "Apple watch"]]);
  const out = await run("merge_price_categories", { categories: ["Apple", "Apple Watch", "Apple watch"], into: "apple watch" });
  assert.deepEqual([out.category, out.moved], ["Apple Watch", 3]);
  assert.deepEqual(await brands(...WATCHES), Array(4).fill("Apple Watch"));
  const labels = (await run("price_categories", {})).categories.map((c) => c.category);
  assert.equal(labels.filter((l) => /^apple/i.test(l)).length, 1);
  assert.equal((await run("merge_price_categories", { categories: ["Apple Watch"], into: "Apple Watch" })).unchanged, true);
  await undoChange(out.token, owner);
  assert.deepEqual(await snapshot(), before);
  await fails("merge_price_categories", { categories: ["Nokia"], into: "Apple Watch" }, /no \\"Nokia\\" category/);
});

await test("a large merge that includes sheet devices can still be undone", async () => {
  await savePriceModels({ models: Array.from({ length: 150 }, (_, i) => ({ name: `Apple Watch Bulk Test Edition Number ${i}`, brand: "Bulk" })) });
  const out = await run("merge_price_categories", { categories: ["Bulk", "iPhone"], into: "Everything" });
  assert.ok(out.moved >= 152);
  assert.deepEqual(await brands("iPhone 13"), ["Everything"]);
  assert.equal(await value("iPhone 13", "Battery"), "450");
  await undoChange(out.token, owner);
  assert.deepEqual(await brands("iPhone 13", "Apple Watch Bulk Test Edition Number 149"), ["iPhone", "Bulk"]);
});

await test("moving particular devices uses the category's existing spelling", async () => {
  const out = await run("move_price_models", { models: ["apple watch se", "Series 7 45mm"], category: "apple watch" });
  assert.equal(out.moved, 2);
  assert.match(out.category, /^Apple [Ww]atch$/);
  await undoChange(out.token, owner);
  assert.deepEqual(await brands("Apple Watch SE", "Series 7 45mm"), ["Apple", "Apple"]);
  await fails("move_price_models", { models: ["Series 99"], category: "Apple" }, /no \\"Series 99\\"/);
});

await test("a new device joins the existing category instead of starting a second spelling", async () => {
  await run("merge_price_categories", { categories: ["Apple", "Apple Watch"], into: "Apple Watch" });
  const added = await run("create_price", { model: "Apple Watch Series 10", repairType: "Battery", price: "650", brand: "Apple" });
  assert.equal(added.brand, "Apple Watch");
  await savePriceModels({ models: [{ name: "Watch 11", brand: "apple  WATCH" }] }); // the Add device form
  assert.deepEqual(await brands("Apple Watch Series 10", "Watch 11"), ["Apple Watch", "Apple Watch"]);
  assert.equal(deriveBrand("Apple Watch SE", ""), "Apple Watch");
  assert.equal(deriveBrand("Galaxy Watch 6", ""), "Other");
});

await test("renaming a device keeps its prices, category and linked stock", async () => {
  await run("remove_price", { model: "iPhone 14", repairType: "OLED Screen" });
  await saveInventoryLink({ itemKey: "batteries|14|", model: "iPhone 14", repairType: "Battery" });
  const before = await snapshot();
  const out = await run("rename_price_model", { model: "iPhone 14", newName: "iPhone 14 (6.1)" });
  assert.equal(await row("iPhone 14"), undefined);
  assert.deepEqual([(await row("iPhone 14 (6.1)")).brand, await value("iPhone 14 (6.1)", "Battery")], ["iPhone", "500"]);
  assert.equal((await listInventoryLinks())[0].model, "iPhone 14 (6.1)");
  await undoChange(out.token, owner);
  assert.deepEqual(await snapshot(), before, "a removed sheet price doesn't come back");
  assert.equal((await listInventoryLinks())[0].model, "iPhone 14");
  await fails("rename_price_model", { model: "iPhone 14", newName: "iPhone 13" }, /already on the Prices tab/);
});

await test("renaming a repair option keeps each price and leaves a clash alone", async () => {
  await savePriceModels({ models: [{ name: "iPhone 13", brand: "iPhone", entries: [{ type: "Battery Replacement", value: "470" }] }] });
  const before = await snapshot();
  const out = await run("rename_price_option", { repairType: "battery", newName: "battery replacement" });
  assert.equal(out.repairType, "Battery Replacement");
  assert.deepEqual(out.alreadyHaveBoth, ["iPhone 13"]);
  assert.deepEqual([await value("iPhone 14", "Battery Replacement"), await value("iPhone 14", "Battery")], ["500", undefined]);
  assert.deepEqual([await value("iPhone 13", "Battery"), await value("iPhone 13", "Battery Replacement")], ["450", "470"]);
  assert.equal((await listInventoryLinks())[0].repairType, "Battery Replacement");
  await undoChange(out.token, owner);
  assert.deepEqual(await snapshot(), before);
  const recased = await run("rename_price_option", { repairType: "OLED Screen", newName: "Oled Display", model: "iPhone 13" });
  assert.equal(recased.renamedOn, 1);
  await undoChange(recased.token, owner);
});

await test("removing a price or a device needs a clear request, and comes back with Undo", async () => {
  const before = await snapshot();
  const one = await run("remove_price", { model: "iPhone 13", repairType: "OLED Screen" });
  assert.equal(await value("iPhone 13", "OLED Screen"), undefined);
  await undoChange(one.token, owner);
  const device = await run("remove_price", { model: "iPhone 13", wholeDevice: true }, { ...owner, requestText: "remove the iphone 13" });
  assert.equal(await row("iPhone 13"), undefined);
  await undoChange(device.token, owner);
  assert.deepEqual(await snapshot(), before);
  await fails("remove_price", { model: "iPhone 13" }, /either repairType or wholeDevice/);
  await fails("remove_price", { model: "iPhone 13", wholeDevice: true }, /didn't name/, { ...owner, requestText: "remove the iphone 14" });
});

await test("saved searches can be added, renamed and removed", async () => {
  const labels = async () => (await listCommonSearches()).map((s) => s.label);
  await run("edit_saved_search", { action: "add", search: "watch battery" });
  const renamed = await run("edit_saved_search", { action: "rename", search: "watch battery", label: "Watch batteries" });
  assert.deepEqual(await labels(), ["Watch batteries"]);
  await undoChange(renamed.token, owner);
  assert.deepEqual(await labels(), ["watch battery"]);
  const removed = await run("edit_saved_search", { action: "remove", search: "watch battery" });
  assert.deepEqual(await labels(), []);
  await undoChange(removed.token, owner);
  assert.deepEqual(await labels(), ["watch battery"]);
});

await test("only the owner can reorganise the list, and only when asked", async () => {
  const CHANGES = ["merge_price_categories", "move_price_models", "rename_price_model", "rename_price_option", "remove_price", "edit_saved_search"];
  const names = (ctx) => toolsFor(ctx).map((t) => t.name);
  for (const name of CHANGES) { assert.ok(names(owner).includes(name), name); assert.ok(!names(staff).includes(name), name); }
  assert.ok(names(staff).includes("price_categories"));
  await fails("merge_price_categories", { categories: ["Apple Watch"], into: "Watches" }, /Not permitted/, staff);
  await fails("merge_price_categories", { categories: ["Apple Watch"], into: "Watches" }, /didn.t ask for a change/, { ...owner, changeIntent: false });
  for (const said of ["Merge Apple, Apple Watch and Apple watch into one category", "combine the watch categories", "consolidate the Apple categories"]) assert.ok(CHANGE_REQUEST.test(said), said);
  // The page reloads Prices after each of these, and after their Undo.
  const page = readFileSync(new URL("../assets/orin.js", import.meta.url), "utf8");
  for (const name of [...CHANGES, "priceCategory", "priceModelRenamed", "priceOptionRenamed", "priceModelRemoved", "priceSearch"]) assert.match(page, new RegExp(`${name}: \\["prices"\\]`), name);
});

console.log(`\n${passed} price category tests passed`);
