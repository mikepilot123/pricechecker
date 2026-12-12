// Supplier details (who we bought from, what we paid) are accounting
// information. Devices with the Accounting section hidden (Settings →
// Devices) get repairs and parts orders with those details taken out, on the
// server, so nothing reaches the browser for them to see.

/** A repair activity line that says what was paid or which supplier was used. */
export function isSupplierCostLine(msg) {
  const s = String(msg || "");
  return /^Parts check:\s*(paid|nothing spent)/i.test(s) || /\b(supplier cost|recorded on Expenses)\b/i.test(s);
}

/** The repair's "[iso] summary" history text without supplier lines. */
export function scrubHistory(history) {
  if (!history) return history;
  return String(history).split("\n").filter((line) => !isSupplierCostLine(line.replace(/^\[[^\]]*\]\s*/, ""))).join("\n");
}

/** A repair as a device without Accounting sees it. */
export function scrubTicket(ticket) {
  if (!ticket || typeof ticket !== "object") return ticket;
  const out = { ...ticket, history: scrubHistory(ticket.history), partsCheckExpenseId: "" };
  // "expense" says a supplier was paid; keep only whether the check is done.
  if (out.partsCheck === "expense" || out.partsCheck === "none") out.partsCheck = "done";
  delete out.partsOrders;
  return out;
}

export const scrubTickets = (list) => (Array.isArray(list) ? list.map(scrubTicket) : list);

/** A parts order without its supplier, cost or supplier invoice. */
export function scrubPartsOrder(order) {
  if (!order || typeof order !== "object") return order;
  const vendor = String(order.vendor || "").trim();
  let shipmentName = String(order.shipmentName || "");
  if (vendor && shipmentName.toLowerCase().includes(vendor.toLowerCase())) {
    shipmentName = shipmentName.replace(new RegExp(vendor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "ig"), "Supplier");
  }
  return { ...order, vendor: "", shipmentName, unitCost: null, totalCost: null, sourceDocumentUrl: null, paymentStatus: null, costsHidden: true };
}

export const scrubPartsOrders = (list) => (Array.isArray(list) ? list.map(scrubPartsOrder) : list);

/** Fields a device without Accounting may not set on a parts order. */
export function stripSupplierFields(body) {
  for (const key of ["vendor", "unitCost", "sourceDocumentUrl", "paymentStatus"]) delete body[key];
  return body;
}
