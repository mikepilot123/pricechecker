import { sql } from "../db.js";
import { listInventory } from "../inventory.js";
import { listPartsOrders } from "../parts-orders.js";
import { addDays, todayLocal } from "../orin/forecast.js";
import { BUSINESS_TIMEZONE } from "../orin/config.js";
import { names, projectRange, quantile, round, selectForecast } from "./statistics.js";
import { predictiveSettings } from "./store.js";

const normalize = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const DAY = 86400000;

export function rankInventoryDemand({ items, movements, orders, realized = [], settings, today, days }) {
  const daily = new Map();
  const deltas = new Map();
  const orderKey = (order) => order.inventoryItemKey || exactOrders.get(normalize(order.part));
  const exactOrders = new Map();
  for (const item of items) {
    const label = normalize([item.section, item.device || item.item, item.quality].join(" "));
    exactOrders.set(label, exactOrders.has(label) ? null : item.key);
  }
  const oldest = movements.reduce((day, row) => !day || row.day < day ? row.day : day, null);
  for (const row of movements) {
    if (!daily.has(row.inventory_item_key)) daily.set(row.inventory_item_key, new Map());
    daily.get(row.inventory_item_key).set(row.day, Number(row.units) || 0);
    deltas.set(row.inventory_item_key, (deltas.get(row.inventory_item_key) || 0) + Number(row.net_units ?? row.units ?? 0));
  }
  const orderByKey = new Map();
  const globalLead = [];
  let unmappedIncoming = 0;
  for (const order of orders) {
    if (order.status === "cancelled") continue;
    const key = orderKey(order);
    if (key) orderByKey.set(key, [...(orderByKey.get(key) || []), order]);
    else if (["ordered", "backordered"].includes(order.status)) unmappedIncoming++;
    if (order.orderedAt && order.arrivedAt) {
      const lead = (Date.parse(order.arrivedAt) - Date.parse(order.orderedAt)) / DAY;
      if (lead >= 0 && lead < 120) globalLead.push(lead);
    }
  }
  const globalLeadDays = globalLead.length >= 5 ? Math.round(quantile(globalLead, 0.5)) : null;
  const realizedByKey = new Map(realized.map((row) => [row.inventory_item_key, row]));
  const trackedDays = oldest ? Math.min(120, Math.floor((Date.parse(today) - Date.parse(oldest)) / DAY)) : 0;
  const rows = items.map((item) => {
    const orders = orderByKey.get(item.key) || [];
    const prior = orders.find((order) => order.unitCost > 0);
    const ownLead = orders.filter((o) => o.arrivedAt && o.orderedAt).map((o) => (Date.parse(o.arrivedAt) - Date.parse(o.orderedAt)) / DAY).filter((d) => d >= 0 && d < 120);
    const lead = ownLead.length >= 3 ? Math.round(quantile(ownLead, 0.5)) : globalLeadDays;
    const inventory = Number(item.quantity) || 0;
    const reserved = /\bsold\b|\breserved\b/i.test(item.note || "") && inventory > 0 ? 1 : 0;
    const onHand = Math.max(0, inventory - reserved);
    const onOrder = orders.filter((o) => o.status === "ordered").reduce((n, o) => n + Number(o.quantity || 0), 0);
    const backordered = orders.filter((o) => o.status === "backordered").reduce((n, o) => n + Number(o.quantity || 0), 0);
    const actual = daily.get(item.key) || new Map();
    const values = Array.from({ length: trackedDays }, (_, i) => actual.get(addDays(today, i - trackedDays)) || 0);
    const model = selectForecast(values, days + (lead ?? 0), { sparse: true, window: 14 });
    const demand = model.available ? model.daily.slice(0, days).reduce((a, b) => a + b, 0) : null;
    const need = model.available && lead != null ? model.daily.reduce((a, b) => a + b, 0) : null;
    const reorder = need == null ? null : Math.max(0, Math.ceil(need - onHand - onOrder));
    const consumed = Math.max(0, deltas.get(item.key) || 0);
    const slow = trackedDays >= 60 && onHand > 0 && consumed <= 1;
    const dayRate = demand == null ? null : demand / days;
    const stockoutInDays = dayRate > 0 ? round(onHand / dayRate) : null;
    const realizedRepairs = realizedByKey.get(item.key);
    const expectedReturn = prior && Number(realizedRepairs?.samples) >= 5 ? {
      percent: round(100 * (Number(realizedRepairs.average_revenue) - prior.unitCost) / prior.unitCost),
      samples: Number(realizedRepairs.samples),
    } : null;
    return {
      key: item.key, name: item.device || item.item, section: item.section, quality: item.quality,
      onHand, reserved, onOrder, backordered, consumed, leadDays: lead, unitCost: prior?.unitCost ?? null,
      demand: demand == null ? null : round(demand), interval: demand == null ? null : projectRange(model, demand, days),
      method: model.method ? names[model.method] : null, backtest: model.backtest?.find((s) => s.method === model.method) || null,
      reorder, cost: reorder == null || !prior ? null : round(reorder * prior.unitCost),
      stockoutInDays,
      reorderBy: reorder > 0 && stockoutInDays != null ? addDays(today, Math.max(0, Math.floor(stockoutInDays - lead))) : null,
      strategy: slow ? consumed ? "Slow moving" : "No recorded usage" : model.available ? "Stock regularly" : "Review case by case",
      turnover: onHand > 0 ? round(consumed / onHand) : null,
      expectedReturn,
    };
  });
  const recommendations = rows.filter((r) => r.reorder > 0).sort((a, b) => a.reorderBy.localeCompare(b.reorderBy)
    || (b.expectedReturn?.percent ?? -Infinity) - (a.expectedReturn?.percent ?? -Infinity) || b.demand - a.demand);
  let remaining = settings.inventoryBudget;
  for (const row of recommendations) {
    row.withinBudget = remaining != null && row.cost != null ? row.cost <= remaining : null;
    if (row.withinBudget) remaining = round(remaining - row.cost);
  }
  return {
    generatedAt: new Date().toISOString(), days, trackedDays, inventoryBudget: settings.inventoryBudget, unmappedIncoming,
    recommendations: recommendations.slice(0, 20), slow: rows.filter((r) => r.strategy === "Slow moving" || r.strategy === "No recorded usage").sort((a, b) => b.onHand - a.onHand).slice(0, 12),
    stockedOnDemand: rows.filter((r) => r.strategy === "Review case by case").length,
    demand: rows.filter((r) => r.demand != null).sort((a, b) => b.demand - a.demand).slice(0, 20),
    notes: ["Demand uses recorded consumption. Turnover nets out returns. Untracked stockouts can hide demand, and a part with no usage may be untracked.",
      "Incoming stock counts only matched, ordered lines. In-transit stock can arrive after a shortage; backorders are excluded.",
      "Parts return is a proxy: typical revenue on at least five collected single-part repairs less the last matched unit cost. It excludes labor, overhead and unrecorded landed fees. A reservation note is treated as one reserved unit.",
      "Purchases require review. A budget flag compares estimates with the owner’s inventory budget."],
  };
}

export async function inventoryDemandForecast({ days = 21, inventory, now = new Date() } = {}) {
  const today = todayLocal(now);
  const horizon = Math.max(7, Math.min(60, Math.round(Number(days) || 21)));
  const from = addDays(today, -120);
  const [items, movements, orders, settings, realized] = await Promise.all([
    inventory ? Promise.resolve(inventory) : listInventory({ signal: AbortSignal.timeout(3500) }).then((result) => result.items),
    sql`SELECT inventory_item_key, to_char(created_at AT TIME ZONE ${BUSINESS_TIMEZONE}, 'YYYY-MM-DD') AS day,
           COALESCE(SUM(-delta) FILTER (WHERE delta < 0), 0) AS units, -SUM(delta) AS net_units FROM inventory_movements
         WHERE created_at >= (${from}::date::timestamp AT TIME ZONE ${BUSINESS_TIMEZONE})
           AND created_at < (${today}::date::timestamp AT TIME ZONE ${BUSINESS_TIMEZONE})
           AND ticket_id <> ''
         GROUP BY 1, 2`,
    listPartsOrders(),
    predictiveSettings(),
    sql`WITH single_part AS (
          SELECT ticket_id, MIN(inventory_item_key) AS inventory_item_key
          FROM inventory_movements WHERE ticket_id <> ''
          GROUP BY ticket_id HAVING COUNT(DISTINCT inventory_item_key) = 1 AND SUM(delta) = -1
        )
        SELECT p.inventory_item_key, COUNT(*)::int AS samples,
          AVG(t.repair_cost - COALESCE(t.refunded_total,0)) AS average_revenue
        FROM single_part p JOIN tickets t ON t.id = p.ticket_id
        WHERE t.deleted_at IS NULL AND t.status = 'Picked Up' AND t.repair_cost > 0
          AND t.picked_up_at >= (${from}::date::timestamp AT TIME ZONE ${BUSINESS_TIMEZONE})
          AND t.picked_up_at < (${today}::date::timestamp AT TIME ZONE ${BUSINESS_TIMEZONE}) GROUP BY 1`,
  ]);
  return rankInventoryDemand({ items, movements, orders, realized, settings, today, days: horizon });
}
