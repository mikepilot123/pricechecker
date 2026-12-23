import { sql } from "./db.js";

import { TABS, fetchTab, mergePriceOverrides, priceModelKey, rowsToModels } from "../assets/price-catalog.js";

export { priceModelKey };

/** The live Prices tab, with published sheet prices and database edits merged. */
export async function listShopPrices() {
  const [sheet, overrides] = await Promise.all([
    Promise.all(TABS.map(async (tab) => {
      const rows = await fetchTab(tab, { signal: AbortSignal.timeout(8000) });
      const { models } = rowsToModels(rows, tab.key);
      if (!models.length) throw new Error("A published price sheet returned no models.");
      return models;
    })).catch(() => { throw new Error("The published Prices tab is unavailable. Try again before quoting or invoicing."); }),
    listPriceModels(),
  ]);
  return mergePriceOverrides(sheet.flat(), overrides);
}

function commonSearchKey(query) {
  return String(query || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function commonSearchId(key) {
  return "PCS:" + key;
}

// Derived straight from the (unique) model key so it's stable and collision
// free. Deriving it by squashing punctuation instead would let "Pixel 7 A"
// and "Pixel 7-A" — two distinct keys — land on the same primary key.
function priceModelId(key) {
  return "PM:" + key;
}

export async function listPriceModels() {
  const models = await sql`
    SELECT id, model_key, name, brand, sort_order, deleted_at, updated_at
    FROM price_models
    ORDER BY sort_order ASC, lower(name) ASC
  `;
  const entries = await sql`SELECT model_id, repair_type, value FROM price_entries ORDER BY id ASC`;

  const byModel = new Map();
  for (const entry of entries) {
    if (!byModel.has(entry.model_id)) byModel.set(entry.model_id, []);
    byModel.get(entry.model_id).push({ type: entry.repair_type, value: entry.value || "" });
  }

  return models.map((model) => ({
    id: model.id,
    key: model.model_key,
    name: model.name,
    brand: model.brand || "",
    sortOrder: model.sort_order || 0,
    deleted: !!model.deleted_at,
    updated: model.updated_at ? new Date(model.updated_at).toISOString() : null,
    entries: byModel.get(model.id) || [],
  }));
}

export async function listCommonSearches() {
  const rows = await sql`
    SELECT id, query, label, use_count, last_used_at, updated_at
    FROM price_common_searches
    WHERE deleted_at IS NULL
    ORDER BY use_count DESC, last_used_at DESC NULLS LAST, updated_at DESC
  `;
  return rows.map((row) => ({
    id: row.id,
    query: row.query,
    label: row.label || row.query,
    useCount: row.use_count || 0,
    lastUsedAt: row.last_used_at ? new Date(row.last_used_at).toISOString() : null,
    updated: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  }));
}

export async function saveCommonSearch({ query, label } = {}) {
  const cleanQuery = String(query || "").trim().replace(/\s+/g, " ");
  if (!cleanQuery) throw new Error("Search text is required");
  const key = commonSearchKey(cleanQuery);
  const id = commonSearchId(key);
  const cleanLabel = String(label || "").trim().replace(/\s+/g, " ");
  await sql`
    INSERT INTO price_common_searches (id, query, query_key, label, deleted_at)
    VALUES (${id}, ${cleanQuery}, ${key}, ${cleanLabel}, NULL)
    ON CONFLICT (query_key) DO UPDATE SET
      query = EXCLUDED.query,
      label = EXCLUDED.label,
      deleted_at = NULL,
      updated_at = now()
  `;
  return id;
}

export async function recordCommonSearchUse({ id, query } = {}) {
  const cleanId = String(id || "").trim();
  const cleanQuery = String(query || "").trim().replace(/\s+/g, " ");
  if (!cleanId && !cleanQuery) throw new Error("Search id or query is required");
  const key = commonSearchKey(cleanQuery);
  await logSearchEvent(cleanId, cleanQuery);
  if (cleanId) {
    const rows = await sql`
      UPDATE price_common_searches
      SET use_count = use_count + 1, last_used_at = now(), updated_at = now()
      WHERE id = ${cleanId} AND deleted_at IS NULL
      RETURNING id
    `;
    return rows[0]?.id || "";
  }

  const generatedId = commonSearchId(key);
  const rows = await sql`
      INSERT INTO price_common_searches (id, query, query_key, label, use_count, last_used_at, deleted_at)
      VALUES (${generatedId}, ${cleanQuery}, ${key}, '', 1, now(), NULL)
      ON CONFLICT (query_key) DO UPDATE SET
        query = EXCLUDED.query,
        deleted_at = NULL,
        use_count = price_common_searches.use_count + 1,
        last_used_at = now(),
        updated_at = now()
      RETURNING id
    `;
  return rows[0]?.id || "";
}

// Dated record of each search (Smart restock). Saved-search clicks arrive
// with only an id, so their text is looked up. Best effort — a logging
// failure never breaks the search itself. Old rows are trimmed occasionally.
async function logSearchEvent(id, query) {
  try {
    let text = query;
    if (!text && id) {
      const rows = await sql`SELECT query FROM price_common_searches WHERE id = ${id}`;
      text = rows[0]?.query || "";
    }
    const key = commonSearchKey(text);
    if (!key) return;
    await sql`INSERT INTO price_search_events (query_key, query) VALUES (${key}, ${text.slice(0, 120)})`;
    if (Math.random() < 0.02) {
      await sql`DELETE FROM price_search_events WHERE created_at < now() - interval '400 days'`;
    }
  } catch (err) {
    console.error("Couldn't log price search:", err);
  }
}

/** Searches per phrase over the last `days` days (Smart restock). */
export async function searchDemand(days = 60) {
  const span = Math.min(400, Math.max(1, Math.round(Number(days) || 60)));
  const rows = await sql`
    SELECT query_key, MAX(query) AS query, COUNT(*)::int AS count, MAX(created_at) AS last_at
    FROM price_search_events
    WHERE created_at >= now() - (${span} || ' days')::interval
    GROUP BY query_key
    ORDER BY count DESC
    LIMIT 2000
  `;
  const first = await sql`SELECT MIN(created_at) AS first_at FROM price_search_events`;
  return {
    days: span,
    trackingSince: first[0]?.first_at ? new Date(first[0].first_at).toISOString() : null,
    searches: rows.map((r) => ({ query: r.query, count: r.count, lastAt: r.last_at ? new Date(r.last_at).toISOString() : null })),
  };
}

export async function renameCommonSearch({ id, query, label } = {}) {
  const cleanId = String(id || "").trim();
  const cleanQuery = String(query || "").trim().replace(/\s+/g, " ");
  const key = commonSearchKey(cleanQuery);
  const cleanLabel = String(label || "").trim().replace(/\s+/g, " ");
  if (!cleanId && !cleanQuery) throw new Error("Search id or query is required");
  const rows = cleanId
    ? await sql`
      UPDATE price_common_searches
      SET label = ${cleanLabel}, updated_at = now()
      WHERE id = ${cleanId}
      RETURNING id
    `
    : await sql`
      UPDATE price_common_searches
      SET label = ${cleanLabel}, updated_at = now()
      WHERE query_key = ${key}
      RETURNING id
    `;
  return rows[0]?.id || "";
}

export async function deleteCommonSearch({ id, query } = {}) {
  const cleanId = String(id || "").trim();
  const cleanQuery = String(query || "").trim().replace(/\s+/g, " ");
  if (!cleanId && !cleanQuery) throw new Error("Search id or query is required");
  const key = commonSearchKey(cleanQuery);
  const rows = cleanId
    ? await sql`
      UPDATE price_common_searches
      SET deleted_at = now(), updated_at = now()
      WHERE id = ${cleanId}
      RETURNING id
    `
    : await sql`
      UPDATE price_common_searches
      SET deleted_at = now(), updated_at = now()
      WHERE query_key = ${key}
      RETURNING id
    `;
  return rows[0]?.id || "";
}

/** A category (brand) name's matching key: "Apple watch" and "Apple  Watch" are the same category. */
export const priceCategoryKey = priceModelKey;

// A model being added files under the category already in use, however its name was
// typed, so "Apple watch" can't become a second "Apple Watch".
async function categorySpelling(brand, key) {
  const rows = await sql`
    SELECT brand, EXISTS (SELECT 1 FROM price_models WHERE model_key = ${key}) AS listed
    FROM price_models
    WHERE deleted_at IS NULL AND lower(regexp_replace(btrim(brand), '\\s+', ' ', 'g')) = ${priceCategoryKey(brand)}
    GROUP BY brand ORDER BY count(*) DESC, brand LIMIT 1
  `;
  return rows.length && !rows[0].listed ? rows[0].brand : brand;
}

/**
 * Upserts a batch of models and their prices — the Settings editor sends only
 * what actually changed, so this stays a short list even for a bulk edit.
 *
 * An entry saved as "" is stored rather than deleted: for a sheet-backed model
 * that's the only way to express "hide the sheet's value for this repair",
 * which the merge step honours by dropping the row.
 */
export async function savePriceModels({ models } = {}) {
  const list = Array.isArray(models) ? models : [];
  const saved = [];

  for (const raw of list) {
    const name = String((raw && raw.name) || "").trim();
    if (!name) continue;
    const key = priceModelKey(name);
    const id = priceModelId(key);
    const givenBrand = String((raw && raw.brand) || "").trim();
    const brand = givenBrand ? await categorySpelling(givenBrand, key) : "";
    const deletedAt = raw && raw.deleted ? new Date().toISOString() : null;
    const sortOrder = Number.isFinite(Number(raw && raw.sortOrder)) ? Number(raw.sortOrder) : 0;

    await sql`
      INSERT INTO price_models (id, model_key, name, brand, sort_order, deleted_at)
      VALUES (${id}, ${key}, ${name}, ${brand}, ${sortOrder}, ${deletedAt})
      ON CONFLICT (model_key) DO UPDATE SET
        name = EXCLUDED.name,
        brand = CASE WHEN EXCLUDED.brand <> '' THEN EXCLUDED.brand ELSE price_models.brand END,
        deleted_at = EXCLUDED.deleted_at,
        updated_at = now()
    `;

    const entries = Array.isArray(raw && raw.entries) ? raw.entries : [];
    for (const entry of entries) {
      const type = String((entry && entry.type) || "").trim();
      if (!type) continue;
      const value = String(entry && entry.value != null ? entry.value : "").trim();
      await sql`
        INSERT INTO price_entries (model_id, repair_type, value)
        VALUES (${id}, ${type}, ${value})
        ON CONFLICT (model_id, repair_type) DO UPDATE SET
          value = EXCLUDED.value,
          updated_at = now()
      `;
    }
    saved.push(id);
  }

  return { saved: saved.length, ids: saved };
}

/**
 * Soft-deletes a model so it disappears from the Prices tab. Soft rather than
 * hard because the model may be a sheet row: the CSV would just re-add it on
 * the next sync, so the tombstone has to survive to keep suppressing it.
 */
export async function deletePriceModel({ id, name } = {}) {
  const targetId = String(id || "").trim() || priceModelId(priceModelKey(name));
  if (!targetId || targetId === "PM:") throw new Error("id or name is required");

  // A sheet-only model has no row yet — insert the tombstone so deleting a
  // model that was never edited in-app still hides it.
  const key = targetId.startsWith("PM:") ? targetId.slice(3) : priceModelKey(name);
  await sql`
    INSERT INTO price_models (id, model_key, name, brand, deleted_at)
    VALUES (${targetId}, ${key}, ${String(name || key)}, '', now())
    ON CONFLICT (model_key) DO UPDATE SET deleted_at = now(), updated_at = now()
  `;
  return targetId;
}

/** Restores a soft-deleted model. */
export async function restorePriceModel({ id, name } = {}) {
  const targetId = String(id || "").trim() || priceModelId(priceModelKey(name));
  if (!targetId || targetId === "PM:") throw new Error("id or name is required");
  await sql`UPDATE price_models SET deleted_at = NULL, updated_at = now() WHERE id = ${targetId}`;
  return targetId;
}

/**
 * Files models under a category, in one statement. A model that only exists in
 * the published sheet gets a row that carries just its category.
 */
export async function setPriceCategory(names, brand) {
  const list = [...new Map(names.map((name) => [priceModelKey(name), String(name).trim()])).entries()].filter(([key]) => key);
  if (!list.length) return 0;
  const rows = await sql`
    INSERT INTO price_models (id, model_key, name, brand)
    SELECT 'PM:' || model_key, model_key, name, ${brand}
    FROM unnest(${list.map(([key]) => key)}::text[], ${list.map(([, name]) => name)}::text[]) AS m (model_key, name)
    ON CONFLICT (model_key) DO UPDATE SET brand = EXCLUDED.brand, updated_at = now()
    RETURNING id
  `;
  return rows.length;
}

/**
 * Renames a listed model: its prices, category and the stock parts linked to it
 * move to the new name, and the old name is hidden (it may be a sheet row, which
 * would otherwise come back on the next sync). All or nothing.
 */
export async function renamePriceModel(row, newName) {
  const from = priceModelKey(row.name);
  const to = priceModelKey(newName);
  if (from === to) {
    await sql`UPDATE price_models SET name = ${newName}, updated_at = now() WHERE model_key = ${from}`;
    return;
  }
  const id = priceModelId(to);
  await sql.transaction([
    sql`
      INSERT INTO price_models (id, model_key, name, brand, sort_order)
      VALUES (${id}, ${to}, ${newName}, ${row.brand || ""}, COALESCE((SELECT sort_order FROM price_models WHERE model_key = ${from}), 0))
      ON CONFLICT (model_key) DO UPDATE SET name = EXCLUDED.name, brand = EXCLUDED.brand, sort_order = EXCLUDED.sort_order, deleted_at = NULL, updated_at = now()
    `,
    // Prices left on a model of that name that was removed earlier don't come back
    // (blank, not deleted: a blank also keeps a price hidden that the sheet lists).
    sql`UPDATE price_entries SET value = '', updated_at = now() WHERE model_id = ${id}`,
    sql`
      INSERT INTO price_entries (model_id, repair_type, value)
      SELECT ${id}, repair_type, value
      FROM unnest(${row.prices.map((p) => p.type)}::text[], ${row.prices.map((p) => p.value)}::text[]) AS e (repair_type, value)
      ON CONFLICT (model_id, repair_type) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
    `,
    sql`
      INSERT INTO price_models (id, model_key, name, brand, deleted_at)
      VALUES (${priceModelId(from)}, ${from}, ${row.name}, ${row.brand || ""}, now())
      ON CONFLICT (model_key) DO UPDATE SET deleted_at = now(), updated_at = now()
    `,
    sql`UPDATE inventory_price_links SET model_key = ${to}, model_name = ${newName}, updated_at = now() WHERE model_key = ${from}`,
  ]);
}

/**
 * Renames a repair option on the given models, keeping each price:
 * changes = [{ name, brand, from, to, value }]. Linked stock parts follow. All or nothing.
 */
export async function renamePriceOptions(changes) {
  if (!changes.length) return;
  const keys = changes.map((c) => priceModelKey(c.name));
  const ids = keys.map(priceModelId);
  await sql.transaction([
    sql`
      INSERT INTO price_models (id, model_key, name, brand)
      SELECT * FROM unnest(${ids}::text[], ${keys}::text[], ${changes.map((c) => c.name)}::text[], ${changes.map((c) => c.brand || "")}::text[])
      ON CONFLICT (model_key) DO NOTHING
    `,
    sql`
      INSERT INTO price_entries (model_id, repair_type, value)
      SELECT * FROM unnest(${[...ids, ...ids]}::text[], ${[...changes.map((c) => c.from), ...changes.map((c) => c.to)]}::text[],
                           ${[...changes.map(() => ""), ...changes.map((c) => c.value)]}::text[])
      ON CONFLICT (model_id, repair_type) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
    `,
    sql`
      UPDATE inventory_price_links l SET repair_type = c.new_type, updated_at = now()
      FROM unnest(${keys}::text[], ${changes.map((c) => c.from)}::text[], ${changes.map((c) => c.to)}::text[]) AS c (model_key, old_type, new_type)
      WHERE l.model_key = c.model_key AND l.repair_type = c.old_type
    `,
  ]);
}
