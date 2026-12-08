// Sorin's Prices and Inventory edits (lib/orin/change-tools.js) against PGlite,
// a fake published price sheet and a fake inventory sheet — no network.
import { registerHooks } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import assert from "node:assert/strict";

const standin = new URL("./testing/neon-pglite.mjs", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(specifier === "@neondatabase/serverless" ? standin : specifier, context);
} });
process.env.DATABASE_URL = "pglite://memory";
process.env.INTAKE_PIN = "1234";
process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = "test@example.iam.gserviceaccount.com";
process.env.GOOGLE_PRIVATE_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" });

const { db } = await import("./testing/neon-pglite.mjs");
const { ensureSchema } = await import("../lib/db.js");
const migrations = new URL("../migrations/", import.meta.url);
const files = readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort();
await db.exec(readFileSync(new URL(files[0], migrations), "utf8"));
await ensureSchema();
for (const file of files.slice(1)) await db.exec(readFileSync(new URL(file, migrations), "utf8"));

// SCREENS has a quality column, BATTERIES doesn't.
const sheet = [
  ["SCREENS"],
  ["Device", "Quality", "Quantity"],
  ["iPhone 13", "Soft", "2"],
  ["iPhone 13", "Hard", "1"],
  [""],
  ["BATTERIES"],
  ["Device", "Quantity"],
  ["iPhone 12", "3"],
];
globalThis.fetch = async (url, init = {}) => {
  const href = String(url);
  const json = (data) => new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
  if (href.includes("/export?format=csv")) return new Response(sheet.map((row) => row.join(",")).join("\n"));
  if (href.includes("docs.google.com") && href.includes("/pub")) {
    const gid = new URL(href).searchParams.get("gid");
    if (gid !== "0") return new Response("Model,Screen\nTest other device,100\n");
    return new Response(["Model,Incell Screen,OLED Screen,Battery", "iPhone 13,700,950,450", "iPhone 13 Pro,800,1100,500"].join("\n"));
  }
  if (href.startsWith("https://oauth2.googleapis.com/token")) return json({ access_token: "token", expires_in: 3600 });
  if (href.includes("?fields=sheets.properties")) return json({ sheets: [{ properties: { sheetId: 85811363, title: "Inventory" } }] });
  if (href.endsWith("/values:batchUpdate")) {
    for (const entry of JSON.parse(init.body).data) {
      const [, col, row] = entry.range.match(/!([A-Z]+)(\d+)$/);
      sheet[Number(row) - 1][col.charCodeAt(0) - 65] = String(entry.values[0][0]);
    }
    return json({});
  }
  if (href.endsWith(":batchUpdate")) {
    const request = JSON.parse(init.body).requests[0];
    sheet.splice(request.insertDimension.range.startIndex, 0, ["", "", ""]);
    return json({});
  }
  if (/sheets\.googleapis\.com\/v4\/spreadsheets\/[^/]+\/values\//.test(href) && (init.method || "GET") === "PUT") {
    const [, col, row] = decodeURIComponent(href).match(/!([A-Z]+)(\d+)/);
    sheet[Number(row) - 1][col.charCodeAt(0) - 65] = String(JSON.parse(init.body).values[0][0]);
    return json({});
  }
  throw new Error("Unexpected fetch: " + (init.method || "GET") + " " + href);
};

const { runTool, toolsFor } = await import("../lib/orin/tools.js");
const { undoChange } = await import("../lib/orin/undo.js");
const { CHANGE_REQUEST } = await import("../lib/orin/change-tools.js");
const { invoiceCatalogLines } = await import("../lib/orin/catalog-pricing.js");
const { listShopPrices } = await import("../lib/prices.js");
const { listInventory } = await import("../lib/inventory.js");

const owner = { role: "owner", hidden: [], changeIntent: true, deviceId: "dev-1" };
const staff = { role: "employee", hidden: [], changeIntent: true, deviceId: "dev-2" };
const ok = async (name, input, ctx = owner) => {
  const result = await runTool(name, input, ctx);
  assert.equal(result.isError, false, result.content);
  return JSON.parse(result.content);
};
const fails = async (name, input, ctx, pattern) => {
  const result = await runTool(name, input, ctx);
  assert.equal(result.isError, true, result.content);
  const { error = "", issues = [] } = JSON.parse(result.content);
  assert.match([error, ...issues].join(" "), pattern);
};
const price = async (model, type) => (await listShopPrices()).find((m) => m.name === model)?.prices.find((p) => p.type === type)?.value;
const stock = async (item, quality = "") => (await listInventory()).items.find((i) => i.item === item && i.quality === quality)?.quantity;

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log("  ok  " + name); }

await test("price edits are owner-only by default and inventory edits are open to staff", async () => {
  const names = (ctx) => toolsFor(ctx).map((t) => t.name);
  for (const name of ["update_price", "create_price", "update_inventory", "create_inventory_item"]) assert.ok(names(owner).includes(name), name);
  assert.ok(!names(staff).includes("update_price"));
  assert.ok(!names(staff).includes("create_price"));
  assert.ok(names(staff).includes("update_inventory"));
  await fails("update_price", { model: "iPhone 13", repairType: "Battery", price: "500" }, staff, /Not permitted/);
  await fails("update_price", { model: "iPhone 13", repairType: "Battery", price: "500" }, { ...owner, perms: { editPrices: "off" } }, /Not permitted/);
  await fails("update_inventory", { item: "iPhone 12", change: 1 }, { ...staff, perms: { updateInventory: "owner" } }, /Not permitted/);
  await fails("update_price", { model: "iPhone 13", repairType: "Battery", price: "500" }, { ...owner, changeIntent: false }, /didn.t ask for a change/);
  assert.equal(await price("iPhone 13", "Battery"), "450");
  for (const said of ["Change the iPhone 13 battery price to 500", "reduce the iPhone 12 battery stock by 1", "increase screens by 2", "restock the 13 soft screens"]) assert.ok(CHANGE_REQUEST.test(said), said);
});

await test("update_price changes a listed price and reports old → new", async () => {
  const out = await ok("update_price", { model: "iphone 13", repairType: "oled screen", price: "990" });
  assert.deepEqual(out, { model: "iPhone 13", repairType: "OLED Screen", previous: "950", price: "990", currency: "TTD", updated: true });
  assert.equal(await price("iPhone 13", "OLED Screen"), "990");
  assert.equal(await price("iPhone 13", "Incell Screen"), "700");
  assert.equal((await ok("update_price", { model: "iPhone 13", repairType: "OLED Screen", price: "990" })).unchanged, true);
  await fails("update_price", { model: "iPhone 13", repairType: "Back glass", price: "300" }, owner, /no "Back glass" price\. Its options: Incell Screen, OLED Screen, Battery\. Use create_price/);
  await fails("update_price", { model: "iPhone 99", repairType: "Battery", price: "300" }, owner, /no "iPhone 99" on the Prices tab/);
  await fails("update_price", { model: "iPhone 13", repairType: "Battery", price: "cheap" }, owner, /Invalid input/);
});

await test("create_price adds an option or a new model, and won't overwrite an existing price", async () => {
  const option = await ok("create_price", { model: "iPhone 13 Pro", repairType: "Back Glass", price: "650" });
  assert.equal(option.newModel, false);
  assert.equal(await price("iPhone 13 Pro", "Back Glass"), "650");
  const model = await ok("create_price", { model: "iPhone 17", repairType: "Battery", price: "900", brand: "iPhone" });
  assert.equal(model.newModel, true);
  const added = (await listShopPrices()).find((m) => m.name === "iPhone 17");
  assert.equal(added.brand, "iPhone");
  assert.deepEqual(added.prices.map((p) => [p.type, p.value]), [["Battery", "900"]]);
  await fails("create_price", { model: "iPhone 13", repairType: "battery", price: "1" }, owner, /already has a Battery price \(450\)\. Use update_price/);
  assert.equal(await price("iPhone 13", "Battery"), "450");
});

await test("tool schemas never carry a pattern an AI provider could read as the whole value", async () => {
  // Some providers enforce a tool's schema while the model writes the call and treat a
  // pattern as matching the whole value: a price pattern of \d let only one digit
  // through ($900 saved as 2, then 4, then 9). Any pattern must span the whole value.
  const { ORIN_TOOLS } = await import("../lib/orin/tools.js");
  const loose = [];
  const walk = (node, at) => {
    if (!node || typeof node !== "object") return;
    if (typeof node.pattern === "string" && !(node.pattern.startsWith("^") && node.pattern.endsWith("$"))) loose.push(`${at}: ${node.pattern}`);
    for (const [key, child] of Object.entries(node)) walk(child, `${at}.${key}`);
  };
  for (const tool of ORIN_TOOLS) walk(tool.input_schema, tool.name);
  assert.deepEqual(loose, []);
  assert.equal(ORIN_TOOLS.find((t) => t.name === "create_price").input_schema.properties.price.pattern, undefined);
  // The server still refuses a price with no amount in it, and keeps every digit of one that has.
  await fails("create_price", { model: "iPad 6th Gen", repairType: "LCD Replacement", price: "TBC", brand: "Apple" }, owner, /Give the price as an amount/);
  await ok("create_price", { model: "iPad 6th Gen", repairType: "LCD Replacement", price: "900", brand: "Apple" });
  assert.equal(await price("iPad 6th Gen", "LCD Replacement"), "900");
});

await test("repair options are written in capitalised words, never ALL CAPS; shouted model names are tidied", async () => {
  const { repairLabel, modelLabel, brandFor, deviceNamed } = await import("../lib/orin/price-labels.js");
  for (const [said, label] of [
    ["BATTERY REPLACEMENT", "Battery Replacement"], ["battery replacement", "Battery Replacement"], ["Battery replacement", "Battery Replacement"],
    ["LCD REPLACEMENT", "LCD Replacement"], ["oled screen", "OLED Screen"], ["Incell Screen", "Incell Screen"], ["SCREEN AND FRAME", "Screen and Frame"],
    ["charging  port", "Charging Port"], ["face id repair", "Face ID Repair"], ["back-glass", "Back-Glass"], ["MagSafe ring", "MagSafe Ring"], ["wifi ic", "Wi-Fi IC"],
  ]) assert.equal(repairLabel(said), label, said);
  for (const [said, name] of [
    ["IPAD 10", "iPad 10"], ["ipad 10", "iPad 10"], ["SAMSUNG GALAXY A15", "Samsung Galaxy A15"], ["IPHONE XR", "iPhone XR"],
    ["iPhone 13 Pro Max", "iPhone 13 Pro Max"], ["iPad 7th Gen (10.2)", "iPad 7th Gen (10.2)"], ["Galaxy S24 FE", "Galaxy S24 FE"],
  ]) assert.equal(modelLabel(said), name, said);
  assert.equal(brandFor("iPad 10", "Apple"), "iPad", "an iPad sits with the iPads even when they say Apple");
  assert.equal(brandFor("MacBook Air M2", "apple"), "Apple");
  assert.equal(brandFor("Nokia G20", ""), "Other");
  assert.ok(deviceNamed("iPad 10", "Create ipad10 battery replacement priced at 580"));
  assert.ok(deviceNamed("iPad 10th Gen", "the 10th gen ipad battery"));
  assert.ok(!deviceNamed("iPad 10.2", "create iPad 10 battery replacement priced at 580"));
  assert.ok(!deviceNamed("iPad 10th Gen", "create iPad 10 battery replacement priced at 580"));
  assert.ok(deviceNamed("anything", ""), "nothing to check against outside a chat");
});

await test("create_price saves exactly the device, repair and price asked for, and never a similar device", async () => {
  const asked = (text) => ({ ...owner, requestText: text });
  await ok("create_price", { model: "iPad 10.2", repairType: "Battery", price: "500", brand: "iPad" });

  // A different, similar device from the lookup is refused; the named one is saved, tidied.
  const lookup = await ok("price_lookup", { model: "iPad 10" });
  assert.deepEqual(lookup.matches.map((m) => m.model), ["iPad 10.2"]);
  assert.equal(lookup.exactModelListed, false);
  assert.match(lookup.note, /None of these is "iPad 10" itself/);
  const request = asked("Create iPad 10 battery replacement priced at 580");
  await fails("create_price", { model: "iPad 10.2", repairType: "Battery Replacement", price: "580" }, request, /didn't name "iPad 10\.2"/);
  await fails("update_price", { model: "iPad 10.2", repairType: "Battery", price: "580" }, request, /didn't name "iPad 10\.2"/);
  assert.equal(await price("iPad 10.2", "Battery"), "500", "the similar device is left alone");
  const added = await ok("create_price", { model: "IPAD 10", repairType: "BATTERY REPLACEMENT", price: "580", brand: "Apple" }, request);
  assert.deepEqual([added.model, added.repairType, added.price, added.brand, added.newModel], ["iPad 10", "Battery Replacement", "580", "iPad", true]);
  const row = (await listShopPrices()).find((m) => m.name === "iPad 10");
  assert.equal(row.brand, "iPad");
  assert.deepEqual(row.prices.map((p) => [p.type, p.value]), [["Battery Replacement", "580"]]);

  // A "yes" to "Did you mean iPad 10.2?" counts as naming it (Sorin's last answer is part of the request).
  await ok("update_price", { model: "iPad 10.2", repairType: "battery", price: "520" }, asked("yes\nchange the ipad 10 battery to 520\nDid you mean the iPad 10.2?"));
  assert.equal(await price("iPad 10.2", "Battery"), "520");

  // A new option on a listed model: lower case becomes capitalised, ALL CAPS too.
  const option = await ok("create_price", { model: "iPad 10", repairType: "lcd replacement", price: "900" }, asked("add lcd replacement for the ipad 10 at 900"));
  assert.equal(option.repairType, "LCD Replacement");
  assert.equal(await price("iPad 10", "LCD Replacement"), "900");
});

await test("update_inventory adds, takes away or sets stock for one exact item", async () => {
  const out = await ok("update_inventory", { section: "screens", item: "iphone 13", quality: "soft", change: 3 }, staff);
  assert.deepEqual(out, { section: "SCREENS", item: "iPhone 13", quality: "Soft", previous: 2, quantity: 5, updated: true });
  assert.equal(await stock("iPhone 13", "Soft"), 5);
  assert.equal(await stock("iPhone 13", "Hard"), 1);
  assert.equal((await ok("update_inventory", { item: "iPhone 12", quantity: 7 }, staff)).quantity, 7);
  assert.equal(await stock("iPhone 12"), 7);
  assert.equal((await ok("update_inventory", { item: "iPhone 12", change: -2 }, staff)).quantity, 5);
  await fails("update_inventory", { item: "iPhone 13", change: 1 }, staff, /More than one item matches/);
  await fails("update_inventory", { item: "iPhone 12", change: -9 }, staff, /Only 5 iPhone 12 in stock/);
  await fails("update_inventory", { item: "Galaxy S24", change: 1 }, staff, /no "Galaxy S24" in Inventory/);
  await fails("update_inventory", { item: "iPhone 12", change: 1, quantity: 4 }, staff, /Invalid input/);
  await fails("update_inventory", { item: "iPhone 12" }, staff, /Invalid input/);
  assert.equal(await stock("iPhone 12"), 5);
});

await test("create_inventory_item adds to an existing section only", async () => {
  const out = await ok("create_inventory_item", { section: "batteries", item: "iPhone 14", quantity: 4 }, staff);
  assert.deepEqual(out, { added: true, section: "BATTERIES", item: "iPhone 14", quantity: 4 });
  assert.equal(await stock("iPhone 14"), 4);
  await fails("create_inventory_item", { section: "CAMERAS", item: "iPhone 14", quantity: 1 }, staff, /no "CAMERAS" section/);
  await fails("create_inventory_item", { section: "BATTERIES", item: "iPhone 14", quantity: 1 }, staff, /already exists/);
});

await test("Undo puts prices and stock back, and refuses when the stock count has moved on", async () => {
  // `ok()` returns the tool's result without the token (the model never sees it); runTool's own result carries it.
  const withUndo = async (name, input, ctx = owner) => {
    const result = await runTool(name, input, ctx);
    assert.equal(result.isError, false, result.content);
    assert.ok(result.undo?.label, "an undo comes back");
    assert.doesNotMatch(result.content, /signature|payload/, "the model isn't shown the token");
    return result.undo;
  };
  const priced = await price("iPhone 13", "Incell Screen");
  const priceUndo = await withUndo("update_price", { model: "iPhone 13", repairType: "Incell Screen", price: "777" });
  assert.equal(await price("iPhone 13", "Incell Screen"), "777");
  assert.match((await undoChange(priceUndo, owner)).message, /back to/);
  assert.equal(await price("iPhone 13", "Incell Screen"), priced);

  const optionUndo = await withUndo("create_price", { model: "iPhone 13", repairType: "Speaker", price: "300" });
  assert.equal(await price("iPhone 13", "Speaker"), "300");
  await undoChange(optionUndo, owner);
  assert.equal(await price("iPhone 13", "Speaker"), undefined);
  const modelUndo = await withUndo("create_price", { model: "iPhone 99 Test", repairType: "Battery", price: "1", brand: "iPhone" });
  assert.ok((await listShopPrices()).some((m) => m.name === "iPhone 99 Test"));
  await undoChange(modelUndo, owner);
  assert.ok(!(await listShopPrices()).some((m) => m.name === "iPhone 99 Test"));
  await assert.rejects(undoChange(priceUndo, staff), /another device/);
  await assert.rejects(undoChange(priceUndo, { ...owner, perms: { editPrices: "off" } }), /isn't permitted/);

  const before = await stock("iPhone 12");
  const stockUndo = await withUndo("update_inventory", { item: "iPhone 12", change: 2 }, staff);
  assert.equal(await stock("iPhone 12"), before + 2);
  await undoChange(stockUndo, staff);
  assert.equal(await stock("iPhone 12"), before);
  const moved = await withUndo("update_inventory", { item: "iPhone 12", change: 1 }, staff);
  await ok("update_inventory", { item: "iPhone 12", change: 1 }, staff); // someone else changes it meanwhile
  await assert.rejects(undoChange(moved, staff), /count changed since/);
  assert.equal(await stock("iPhone 12"), before + 2, "left as it is");
});

await test("an Apple Watch crown replacement is the entire housing, everywhere Sorin prices it", async () => {
  const { lookupShopPrice, shopRepairTerms, shopRepairType, isAppleWatch } = await import("../lib/orin/catalog-pricing.js");
  assert.ok(isAppleWatch("Apple Watch Series 8") && isAppleWatch("iWatch SE") && !isAppleWatch("Galaxy Watch 6") && !isAppleWatch("iPhone 13"));
  assert.deepEqual(shopRepairTerms("Apple Watch Series 8", "crown replacement"), { words: ["housing", "replacement"], crownIsHousing: true });
  assert.equal(shopRepairTerms("Galaxy Watch 6", "crown").crownIsHousing, false);
  assert.equal(shopRepairType("Apple Watch Series 8", "Crown Replacement"), "Housing Replacement");
  assert.equal(shopRepairType("Apple Watch Series 8", "CROWN"), "HOUSING");
  assert.equal(shopRepairType("iPhone 13", "Crown Replacement"), "Crown Replacement", "only Apple Watches");

  // The shop lists the watch's housing price (added here the way the Prices tab would have it).
  await ok("create_price", { model: "Apple Watch Series 8", repairType: "Housing Replacement", price: "650" }, { ...owner, requestText: "add Apple Watch Series 8 housing replacement 650" });
  await ok("create_price", { model: "Apple Watch Series 8", repairType: "Battery", price: "200" }, { ...owner, requestText: "add Apple Watch Series 8 battery 200" });

  // Price lookup: asking for the crown returns the housing price, with a note saying why.
  const found = await lookupShopPrice({ model: "Apple Watch Series 8", repair: "crown replacement" });
  assert.deepEqual(found.matches.map((m) => [m.model, m.prices.map((p) => `${p.type}=${p.value}`)]), [["Apple Watch Series 8", ["Housing Replacement=650"]]]);
  assert.match(found.shopTerm, /entire housing/);
  assert.equal((await lookupShopPrice({ model: "Apple Watch Series 8", repair: "battery" })).shopTerm, undefined, "no note for other repairs");

  // Changing and adding a price for the "crown" lands on the housing option.
  const out = await ok("update_price", { model: "Apple Watch Series 8", repairType: "Crown Replacement", price: "700" }, { ...owner, requestText: "Set the Apple Watch Series 8 crown replacement price to 700" });
  assert.deepEqual([out.repairType, out.previous, out.price], ["Housing Replacement", "650", "700"]);
  assert.equal(await price("Apple Watch Series 8", "Housing Replacement"), "700");
  const added = await ok("create_price", { model: "Apple Watch Series 8", repairType: "crown polish", price: "50" }, { ...owner, requestText: "add Apple Watch Series 8 crown polish 50" });
  assert.equal(added.repairType, "Housing Polish");
  // An invoice line for the crown is the housing line.
  const lines = await invoiceCatalogLines([{ model: "Apple Watch Series 8", repairType: "Crown Replacement", qty: 1 }]);
  assert.deepEqual(lines, [{ description: "Apple Watch Series 8 – Housing Replacement", qty: 1, rate: 700 }]);
  // …and the standing rule is in Sorin's instructions.
  const { ORIN_SYSTEM_PROMPT } = await import("../lib/orin/agent.js");
  assert.match(ORIN_SYSTEM_PROMPT, /Apple Watch, a "crown replacement"[^]*entire housing/);
});

console.log(`\n${passed} Sorin price & inventory tests passed`);
