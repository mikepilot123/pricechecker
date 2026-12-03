import { sql } from "../db.js";
import { repairSpendSummaries } from "../expenses.js";
import { ACTIVE_STATUSES, READY_STATUSES } from "../orin/metrics.js";
import { mean, round } from "./statistics.js";

const DAY = 86400000;
const PENDING = [...ACTIVE_STATUSES, ...READY_STATUSES, "No Fix - Client to Collect"];
const FINISHED = [...READY_STATUSES, "Picked Up"];
const PARTS_WAIT = new Set(["Waiting for Parts", "Part to be Ordered", "Part Ordered"]);
const first = (value) => String(value || "").split(/[,;]/)[0].slice(0, 80).trim().toLowerCase();
const brand = (value) => String(value || "").trim().toLowerCase().split(/\s+/)[0];
const stageAge = (age) => age < 7 ? "week" : age < 21 ? "weeks" : "long";
const stamp = (value) => new Date(value).getTime();
const asDate = (value) => value ? new Date(value).toISOString().slice(0, 10) : null;

function features({ status, device, issues, amount_paid, created_at }, asOf) {
  return { status, brand: brand(device), category: first(issues), hasDeposit: Number(amount_paid) > 0, age: stageAge((asOf - stamp(created_at)) / DAY) };
}

/** An inspectable, smoothed empirical cohort. Missing evidence stays unknown. */
export function cohortProbability(sample, input, outcome) {
  const stage = sample.filter((r) => r.status === input.status);
  const similar = stage.filter((r) => r.age === input.age && r.hasDeposit === input.hasDeposit);
  const category = similar.filter((r) => r.brand === input.brand && r.category === input.category);
  const used = category.length >= 15 ? category : similar.length >= 20 ? similar : stage.length >= 30 ? stage : null;
  return used ? { probability: (used.filter((r) => r[outcome]).length + 1) / (used.length + 2), sample: used.length,
    cohort: used === category ? "status, age, deposit, device and issue" : used === similar ? "status, age and deposit" : "status" } : null;
}

function assess(samples, outcome) {
  // Hold out the newest observations and require the training outcome window
  // to end before the held-out observation, even when the same stage recurs.
  const chronological = [...samples].sort((a, b) => a.at - b.at);
  const split = Math.floor(chronological.length * 0.8);
  const test = chronological.slice(split);
  const train = chronological.slice(0, split).filter((r) => r.until < (test[0]?.at || 0));
  const inTraining = new Set(train.map((r) => r.id));
  const errors = test.filter((r) => !inTraining.has(r.id)).flatMap((r) => {
    const p = cohortProbability(train, r, outcome);
    return p ? [(p.probability - Number(r[outcome])) ** 2] : [];
  });
  return { samples: errors.length, brier: errors.length >= 10 ? Math.round(mean(errors) * 1000) / 1000 : null };
}

export async function repairCompletionPredictions({ days = 14, now = new Date() } = {}) {
  const horizon = Math.max(1, Math.min(60, Math.round(Number(days) || 14)));
  const end = now.getTime();
  const mature = new Date(end - horizon * DAY).toISOString();
  const since = new Date(end - 365 * DAY).toISOString();
  const [history, current, shipments] = await Promise.all([
    sql`
      WITH examples AS (
        SELECT DISTINCT ON (v.ticket_id, v.snapshot->>'status')
          v.ticket_id, v.created_at AS observed_at, t.created_at, t.picked_up_at,
          v.snapshot->>'status' AS status, v.snapshot->>'device' AS device,
          v.snapshot->>'issues' AS issues, v.snapshot->>'amountPaid' AS amount_paid
        FROM ticket_versions v JOIN tickets t ON t.id = v.ticket_id
        WHERE t.deleted_at IS NULL AND v.change_type NOT IN ('delete', 'restore', 'import')
          AND v.created_at BETWEEN ${since}::timestamptz AND ${mature}::timestamptz
          AND v.created_at >= t.created_at AND v.snapshot->>'status' = ANY(${PENDING})
          AND (t.picked_up_at IS NULL OR t.picked_up_at > v.created_at)
        ORDER BY v.ticket_id, v.snapshot->>'status', v.created_at
      )
      SELECT e.*, (
        SELECT MIN(v.created_at) FROM ticket_versions v WHERE v.ticket_id = e.ticket_id
          AND v.created_at >= e.observed_at AND v.created_at <= ${now.toISOString()}::timestamptz
          AND v.change_type NOT IN ('delete', 'restore', 'import') AND v.snapshot->>'status' = ANY(${FINISHED})
      ) AS finished_at
      FROM examples e ORDER BY observed_at DESC LIMIT 2500
    `,
    sql`SELECT id, status, device, issues, technician, created_at, repair_due_date, parts_check,
           parts_ordered, inventory_item_key, repair_cost, amount_paid
         FROM tickets WHERE deleted_at IS NULL AND status = ANY(${PENDING})
         ORDER BY repair_due_date ASC NULLS LAST, created_at ASC LIMIT 250`,
    sql`SELECT ticket_id, status, ordered_at, arrived_at
         FROM parts_orders WHERE deleted_at IS NULL AND ordered_at >= ${since}::timestamptz`,
  ]);
  const samples = history.map((r) => {
    const at = stamp(r.observed_at);
    const until = at + horizon * DAY;
    const picked = r.picked_up_at && stamp(r.picked_up_at) <= until;
    return { ...features(r, at), id: r.ticket_id, at, until,
      complete: !!(picked || (r.finished_at && stamp(r.finished_at) <= until)), collected: !!picked };
  });
  const deliveryDays = shipments.filter((r) => r.arrived_at && r.ordered_at).map((r) => (stamp(r.arrived_at) - stamp(r.ordered_at)) / DAY)
    .filter((d) => d >= 0 && d <= 120).sort((a, b) => a - b);
  const lead = deliveryDays.length >= 5 ? Math.round(deliveryDays[Math.floor(deliveryDays.length / 2)]) : null;
  const incoming = new Map(shipments.filter((s) => s.ticket_id && ["ordered", "backordered"].includes(s.status)).map((s) => [s.ticket_id, s]));
  const spend = await repairSpendSummaries(current.filter((r) => ["expense", "none"].includes(r.parts_check) && !r.inventory_item_key).map((r) => r.id));
  const workloads = new Map();
  current.forEach((r) => { if (r.technician && ACTIVE_STATUSES.includes(r.status)) workloads.set(r.technician, (workloads.get(r.technician) || 0) + 1); });
  const predictions = current.map((r) => {
    const inputs = features(r, end);
    const complete = READY_STATUSES.includes(r.status) ? { probability: 1, sample: 0, cohort: "already repaired" } : cohortProbability(samples, inputs, "complete");
    const collected = cohortProbability(samples, inputs, "collected");
    const shipment = incoming.get(r.id);
    const arrival = lead != null && shipment?.status === "ordered" && shipment.ordered_at ? stamp(shipment.ordered_at) + lead * DAY : null;
    const blocked = PARTS_WAIT.has(r.status);
    const completionProbability = blocked && (arrival > end + horizon * DAY || shipment?.status === "backordered") ? null : complete?.probability ?? null;
    const collectionProbability = blocked && completionProbability == null ? null : collected?.probability ?? null;
    const due = asDate(r.repair_due_date);
    const balance = round(Math.max(0, Number(r.repair_cost || 0) - Number(r.amount_paid || 0)));
    const confirmedCost = spend[r.id] && (r.parts_check === "none" || spend[r.id].expenseCount > 0);
    const weightedProfit = collectionProbability == null || !confirmedCost ? null : round(collectionProbability * spend[r.id].profit);
    const priority = blocked ? (shipment ? "Check delivery" : "Verify part availability") : READY_STATUSES.includes(r.status)
      ? "Arrange collection" : due && due <= now.toISOString().slice(0, 10) ? "Review overdue repair" : "Verify approval and next step";
    return {
      id: r.id, device: r.device, issue: first(r.issues), status: r.status, ageDays: Math.max(0, Math.floor((end - stamp(r.created_at)) / DAY)),
      technician: r.technician || null, technicianOpenRepairs: workloads.get(r.technician) || 0,
      due, depositRecorded: inputs.hasDeposit, priority, partsBlocked: blocked,
      estimatedPartArrival: arrival && arrival > end ? asDate(arrival) : null,
      completionProbability, collectionProbability, sample: complete?.sample ?? null, cohort: complete?.cohort ?? null,
      weightedCash: collectionProbability == null ? null : round(collectionProbability * balance),
      weightedProfit,
    };
  });
  const total = (field) => {
    const known = predictions.filter((r) => r[field] != null);
    return { value: known.length ? round(known.reduce((s, r) => s + r[field], 0)) : null, repairs: known.length };
  };
  return {
    days: horizon, generatedAt: now.toISOString(), trainingExamples: samples.length,
    evaluation: { completion: assess(samples, "complete"), collection: assess(samples, "collected") },
    weightedPipelineProfit: total("weightedProfit"), expectedRemainingRepairCash: total("weightedCash"),
    candidates: predictions.length,
    repairs: predictions.sort((a, b) => Number(a.partsBlocked) - Number(b.partsBlocked)
      || Number(!a.due) - Number(!b.due) || (b.weightedProfit || 0) - (a.weightedProfit || 0) || b.ageDays - a.ageDays).slice(0, 20),
    notes: ["Probabilities use recorded status history and comparable repair cohorts. Unknown parts delivery or thin history can prevent an estimate.",
      "Approval and firm delivery dates are not consistently recorded. Cost-unknown and stock-part jobs are excluded from weighted profit.",
      "Pipeline estimates are a cross-check on the sales forecast and are never added to it."],
  };
}
