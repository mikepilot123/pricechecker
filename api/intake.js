import {
  listTickets,
  getTicketById,
  addTicket,
  updateTicket,
  deleteTicket,
  clearAll,
  listBackups,
  restoreBackup,
  listTechnicians,
  addTechnician,
  deleteTechnician,
  listMonthlySales,
  rebuildMonthlySales,
  listTicketNotes,
  listAllTicketNotes,
  addTicketNote,
  deleteTicketNote,
  updateTicketNote,
  refundTicket,
  addTicketOnce,
  ticketsVersion,
  claimWarranty,
} from "../lib/tickets.js";
import { listMedia, addMedia, deleteMedia } from "../lib/media.js";
import { getTicketDiagnostic, listTicketDiagnostics, saveTicketDiagnostic, deleteTicketDiagnostic } from "../lib/diagnostics.js";
import { listCustomers } from "../lib/customers.js";
import { listAppointments, addAppointment, updateAppointment, deleteAppointment, listNewClientBookings, markAppointmentsSeen } from "../lib/appointments.js";
import { listExpenses, addExpense, updateExpense, repairSpendSummaries, deleteExpense, addExpenseCollection, undoExpenseCollection, expenseCashSyncStatus, syncExpensesToCash } from "../lib/expenses.js";
import { agendaFor, agendaSuggestions, addAgendaItem, updateAgendaItem, reorderAgenda, removeAgendaItem, fillAgendaFromSuggestions, moveUnfinished } from "../lib/agenda.js";
import { listSupplierContacts, addSupplierContact, updateSupplierContact, deleteSupplierContact } from "../lib/supplier-contacts.js";
import { listReminders, addReminder, updateReminder, deleteReminder, listReminderNotes, addReminderNote, updateReminderNote, deleteReminderNote } from "../lib/reminders.js";
// Card payments/payouts (lib/card-payments.js, lib/payouts.js) and their
// settings (lib/settings.js) are retired — no more UI to log a swipe or
// record a transfer, so those actions are no longer dispatched here. Only
// accountSummary survives, for the Dashboard's residual "card takings owed"
// tile; the historical data and library code are otherwise untouched.
import { accountSummary } from "../lib/card-payments.js";
import { cashCountDays, saveCashCount, deleteCashCount } from "../lib/cash-counts.js";
import * as heldMoney from "../lib/held-money.js";
import { listBankTransactions, bankAccountSummary, addBankTransaction, updateBankTransaction, deleteBankTransaction, addCashDepositToBank, depositRepairPayment, refundRepairPayment } from "../lib/bank-transactions.js";
import { listPayments, recordPayment, updatePayment, deletePayment } from "../lib/payments.js";
import { linkAccountEntry } from "../lib/payment-log.js";
import { listPartsOrders, addPartsOrder, updatePartsOrder, deletePartsOrder, renamePartsShipment, setPartsShipmentPaymentStatus } from "../lib/parts-orders.js";
import { extractPartsFromPdf } from "../lib/parts-order-extraction.js";
import { scrubTicket, scrubTickets, scrubPartsOrder, scrubPartsOrders, stripSupplierFields } from "../lib/supplier-privacy.js";
import { ensureSchema, blockWritesOnReadOnlyDeployment } from "../lib/db.js";
import { recordSaveFailure, listSaveFailures, isReadAction } from "../lib/save-failures.js";
import { listPartsChecks, countPartsChecks, recordPartsCheck, partsCheckOverview, getSupplierCost, setSupplierCost } from "../lib/parts-check.js";
import { syncInvoicePaymentForTicket } from "../lib/invoices.js";
import { applyCors, checkPin, checkOwnerPin, createBrowserCredential, deviceIdForCredential } from "../lib/security.js";
import { ownerPinSource, verifyOwnerPin, saveOwnerPin } from "../lib/owner-pin.js";
import { registerDevice, isBackupDevice, effectiveHidden, getDevice, listDevices, updateDevice, restrictOtherDevices, setPartsAlertForAll, setMasterDevice, getMasterSetting, isMasterDevice } from "../lib/devices.js";

// Data behind a section the owner can hide per device (lib/devices.js). An
// action is refused only when EVERY section listed for it is hidden, since
// the Dashboard and Targets share the monthly sales history. What the
// sections show is computed from data the rest of the app also needs
// (tickets, invoices), so the app hides those parts too
// (assets/device-access.js); this keeps the figures that exist only for
// these sections off a restricted device.
const BACKUP_READ_ACTIONS = new Set(["deviceAccess", "accountSummary", "bankAccountSummary"]);

const SECTION_GUARDED_ACTIONS = {
  listMonthlySales: ["dashboard", "targets"],
  accountSummary: ["dashboard"],
  listBankTransactions: ["accounting"],
  bankAccountSummary: ["accounting"],
  addBankTransaction: ["accounting"],
  updateBankTransaction: ["accounting"],
  deleteBankTransaction: ["accounting"],
  addCashDepositToBank: ["accounting"],
  listCashCounts: ["accounting"],
  saveCashCount: ["accounting"],
  deleteCashCount: ["accounting"],
  // Accounting → Custom orders and Staff cash (lib/held-money.js).
  listCustomOrders: ["accounting"],
  listCustomOrderRepairs: ["accounting"],
  dismissCustomOrderSuggestion: ["accounting"],
  removeCustomOrderEntry: ["accounting"],
  addCustomOrder: ["accounting"],
  updateCustomOrder: ["accounting"],
  deleteCustomOrder: ["accounting"],
  payCustomOrderSupplier: ["accounting"],
  refundCustomOrder: ["accounting"],
  closeCustomOrder: ["accounting"],
  reopenCustomOrder: ["accounting"],
  listCashAdvances: ["accounting"],
  addCashAdvance: ["accounting"],
  updateCashAdvance: ["accounting"],
  deleteCashAdvance: ["accounting"],
  addAdvanceReceipt: ["accounting"],
  unlinkAdvanceReceipt: ["accounting"],
  addAdvanceReturn: ["accounting"],
  undoAdvanceReturn: ["accounting"],
  writeOffAdvance: ["accounting"],
  listUnlinkedCashExpenses: ["accounting"],
  listExpenses: ["accounting"],
  deleteExpense: ["accounting"],
  getExpenseCashSync: ["accounting"],
  syncExpensesToCash: ["accounting"],
  // A repair's "Supplier cost" (lib/parts-check.js) is an expense too.
  getSupplierCost: ["accounting"],
  setSupplierCost: ["accounting"],
  addExpenseCollection: ["accounting"],
  undoExpenseCollection: ["accounting"],
  listPartsOrders: ["partsOrders"],
  addPartsOrder: ["partsOrders"],
  updatePartsOrder: ["partsOrders"],
  deletePartsOrder: ["partsOrders"],
  renamePartsShipment: ["partsOrders"],
  setPartsShipmentPaymentStatus: ["partsOrders"],
  extractPartsOrderPdf: ["partsOrders"],
};

// Default is 10s, which isn't enough for extractPartsOrderPdf: Gemini answers
// "503 high demand" often enough that the retry chain in
// lib/parts-order-extraction.js needs room to actually wait and re-ask. Retry
// gaps are idle I/O, so this raises the ceiling without raising active CPU.
export const maxDuration = 60;

// Mirrors apps-script/Code.gs's handle(p) dispatch-by-action shape exactly,
// so assets/intake.js needs no changes beyond pointing SCRIPT_URL at this
// endpoint: same { action, pin, ...fields } request shape, same { ok, ... }
// response shape. Two new actions (listBackups, restoreBackup) are additive —
// the current frontend doesn't call them yet, they're for the Settings
// version-history UI.
export default async function handler(req, res) {
  // The frontend (GitHub Pages) is cross-origin from this Vercel deployment.
  applyCors(req, res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (blockWritesOnReadOnlyDeployment(req, res)) return;

  const body = req.method === "GET" ? (req.query || {}) : readBody(req);

  const denied = checkPin(req, body.pin);
  if (denied) {
    return res.status(denied.status).json({ ok: false, error: denied.error });
  }

  const action = body.action || "list";
  try {
    if (action === "registerBrowser") {
      const credential = createBrowserCredential(body.pin);
      if (!credential) return res.status(200).json({ ok: false, error: "Invalid PIN" });
      // Recorded before the credential is handed out, hidden until the owner
      // allows it (lib/devices.js).
      await ensureSchema();
      await registerDevice(deviceIdForCredential(credential), { userAgent: req.headers["user-agent"], purpose: body.purpose });
      return res.status(200).json({ ok: true, credential });
    }
    await ensureSchema();
    const deviceId = deviceIdForCredential(body.pin);
    // The nightly backup's device can read anything the backup needs without
    // the owner allowing it, but can't change anything.
    if (deviceId && !/^list/.test(action) && !BACKUP_READ_ACTIONS.has(action) && await isBackupDevice(deviceId)) {
      return res.status(403).json({ ok: false, error: "The backup device is read-only." });
    }
    // Supplier details (who we paid, how much) only go to devices that can see
    // Accounting (lib/supplier-privacy.js). Looked up once, only when needed.
    let accountingHiddenMemo;
    const accountingHidden = async () => {
      if (accountingHiddenMemo === undefined) {
        const hidden = await effectiveHidden(deviceId, { managed: !!(await ownerPinSource()), userAgent: req.headers["user-agent"] });
        accountingHiddenMemo = hidden.includes("accounting");
      }
      return accountingHiddenMemo;
    };
    const forDevice = async (value, scrub) => ((await accountingHidden()) ? scrub(value) : value);
    const guardedSections = SECTION_GUARDED_ACTIONS[action];
    if (guardedSections) {
      const hidden = await effectiveHidden(deviceId, { managed: !!(await ownerPinSource()), userAgent: req.headers["user-agent"] });
      if (guardedSections.every((section) => hidden.includes(section))) {
        return res.status(403).json({ ok: false, error: "This device doesn't have access to that. Ask the owner to allow it in Settings → Devices." });
      }
    }
    if (action === "deviceAccess") {
      // ownerPin: where the owner PIN comes from — "" until the owner creates
      // one in Settings → Devices, which is what turns permissions on.
      const ownerPin = await ownerPinSource();
      const hidden = await effectiveHidden(deviceId, { managed: !!ownerPin, userAgent: req.headers["user-agent"] });
      // Display choices for this device (not permissions — they apply with or
      // without an owner PIN).
      const device = deviceId ? await getDevice(deviceId, { userAgent: req.headers["user-agent"] }) : null;
      const master = await getMasterSetting();
      return res.status(200).json({
        ok: true, deviceId, managed: !!ownerPin, ownerPin, hidden, hidePartsAlert: !!device?.hidePartsAlert,
        // The master device runs the parts check (lib/parts-check.js).
        isMaster: !!deviceId && master.id === deviceId,
        partsCheckSince: master.since || "",
      });
    }
    if (action === "setOwnerPin") {
      // Creating the first owner PIN needs only the team PIN (checked above);
      // replacing it needs the current one.
      const replacing = !!(await ownerPinSource());
      if (replacing) {
        const ownerDenied = await checkOwnerPin(req, body.ownerPin, verifyOwnerPin);
        if (ownerDenied) return res.status(ownerDenied.status).json({ ok: false, error: ownerDenied.error });
      }
      await saveOwnerPin(body.newOwnerPin, { replacing });
      return res.status(200).json({ ok: true, ownerPin: await ownerPinSource() });
    }
    if (action === "listDevices" || action === "updateDevice" || action === "restrictOtherDevices" || action === "setPartsAlertForAll" || action === "setMasterDevice") {
      const ownerDenied = await checkOwnerPin(req, body.ownerPin, verifyOwnerPin);
      if (ownerDenied) return res.status(ownerDenied.status).json({ ok: false, error: ownerDenied.error });
      if (action === "setMasterDevice") {
        // master: true makes body.id the master; false clears it if it was.
        const current = await getMasterSetting();
        const next = body.master ? String(body.id || "") : (current.id === body.id ? "" : current.id);
        const master = await setMasterDevice(next);
        return res.status(200).json({ ok: true, master, deviceId, devices: await listDevices() });
      }
      if (action === "setPartsAlertForAll") {
        const changed = await setPartsAlertForAll(!!body.hide);
        return res.status(200).json({ ok: true, changed, deviceId, devices: await listDevices() });
      }
      if (action === "restrictOtherDevices") {
        const restricted = await restrictOtherDevices(deviceId);
        return res.status(200).json({ ok: true, restricted, deviceId, devices: await listDevices() });
      }
      if (action === "updateDevice") {
        const device = await updateDevice({ id: body.id, name: body.name, hidden: body.hidden, hidePartsAlert: body.hidePartsAlert });
        return res.status(200).json({ ok: true, device });
      }
      return res.status(200).json({ ok: true, deviceId, devices: await listDevices() });
    }
    if (action === "list") {
      const tickets = await listTickets({ includeDeleted: !!body.includeDeleted });
      return res.status(200).json({ ok: true, tickets: await forDevice(tickets, scrubTickets), version: await ticketsVersion() });
    }
    // The app's once-a-minute "anything new?" check (assets/intake.js).
    if (action === "ticketsVersion") {
      return res.status(200).json({ ok: true, version: await ticketsVersion() });
    }
    if (action === "add") {
      // A retry of an attempt that already saved gets that repair back —
      // and its payment isn't deposited a second time.
      const { ticket, created } = await addTicketOnce(body);
      const accountDeposit = created && body.depositToAccount
        ? await depositForRepair(ticket, body.paymentMethod, Number(ticket.amountPaid) || 0)
        : null;
      return res.status(200).json({ ok: true, ticket: await forDevice(ticket, scrubTicket), accountDeposit, ...(created ? {} : { alreadySaved: true }) });
    }
    if (action === "update") {
      const before = body.depositToAccount ? await getTicketById(body.id) : null;
      // Refunds only go through the "refund" action, which validates them.
      // Likewise the activity line of a recorded payment.
      delete body._refund;
      delete body._paymentLog;
      const ticket = await updateTicket(body);
      // Only what was newly collected goes to the account, never the total
      // paid so far — earlier payments were deposited when they were taken.
      const accountDeposit = before
        ? await depositForRepair(ticket, body.paymentMethod, (Number(ticket.amountPaid) || 0) - (Number(before.amountPaid) || 0))
        : null;
      let invoiceSync = null;
      // Amount Paid is a source-of-truth field for the linked invoice. Run
      // this on the server so an older/cached browser cannot leave the invoice
      // stale. Empty string is a real edit (clear payment), so check presence
      // rather than truthiness.
      if (body.amountPaid !== undefined || body.paid !== undefined) {
        try {
          invoiceSync = await syncInvoicePaymentForTicket(ticket.id);
        } catch (syncError) {
          // Never lose the repair edit because invoice reconciliation failed.
          // Return the warning so the current UI can surface it when supported.
          invoiceSync = { changed: false, error: String(syncError?.message || syncError) };
        }
      }
      return res.status(200).json({ ok: true, ticket: await forDevice(ticket, scrubTicket), invoiceSync, accountDeposit });
    }
    if (action === "claimWarranty") {
      const { ticket, original } = await claimWarranty(body);
      return res.status(200).json({ ok: true, ticket: await forDevice(ticket, scrubTicket), original: await forDevice(original, scrubTicket) });
    }
    if (action === "refund") {
      const { ticket, refund } = await refundTicket(body);
      // The money comes back out of the Account tab; never lose the logged
      // refund if that part fails — report it so staff can add it by hand.
      let accountWithdrawal = null;
      try {
        const withdrawal = await refundRepairPayment({
          method: refund.method,
          amount: refund.amount,
          ticketId: ticket.id,
          customerName: ticket.customerName,
          device: ticket.device,
          reason: refund.reason,
        });
        if (withdrawal) await linkAccountEntry(ticket.id, withdrawal.id, -refund.amount).catch(() => {});
        accountWithdrawal = withdrawal ? { ok: true, withdrawal } : null;
      } catch (err) {
        accountWithdrawal = { ok: false, error: String(err?.message || err) };
      }
      let invoiceSync = null;
      try {
        invoiceSync = await syncInvoicePaymentForTicket(ticket.id);
      } catch (syncError) {
        invoiceSync = { changed: false, error: String(syncError?.message || syncError) };
      }
      return res.status(200).json({ ok: true, ticket: await forDevice(ticket, scrubTicket), refund, accountWithdrawal, invoiceSync });
    }
    // The dated payments behind a repair's or invoice's paid amount
    // (lib/payments.js).
    const paymentActions = { listPayments, recordPayment, updatePayment, deletePayment };
    if (Object.hasOwn(paymentActions, action)) {
      const done = await paymentActions[action](body);
      return res.status(200).json({ ok: true, ...done, tickets: await forDevice(done.tickets, scrubTickets) });
    }
    if (action === "delete") {
      return res.status(200).json({ ok: true, deletedId: await deleteTicket(body) });
    }
    if (action === "clear") {
      const { deletedCount, backup } = await clearAll();
      return res.status(200).json({ ok: true, deletedCount, backup });
    }
    if (action === "listBackups") {
      return res.status(200).json({ ok: true, backups: await listBackups() });
    }
    if (action === "restoreBackup") {
      const { restoredCount, backup, tickets } = await restoreBackup(body);
      return res.status(200).json({ ok: true, restoredCount, backup, tickets: await forDevice(tickets, scrubTickets) });
    }
    if (action === "listTechnicians") {
      return res.status(200).json({ ok: true, technicians: await listTechnicians() });
    }
    if (action === "addTechnician") {
      return res.status(200).json({ ok: true, technicians: await addTechnician(body) });
    }
    if (action === "deleteTechnician") {
      return res.status(200).json({ ok: true, technicians: await deleteTechnician(body) });
    }
    if (action === "listCustomers") {
      return res.status(200).json({ ok: true, customers: await listCustomers() });
    }
    if (action === "listMedia") {
      return res.status(200).json({ ok: true, media: await listMedia(body.ticketId) });
    }
    if (action === "addMedia") {
      return res.status(200).json({ ok: true, media: await addMedia(body) });
    }
    if (action === "deleteMedia") {
      return res.status(200).json({ ok: true, deletedId: await deleteMedia(body) });
    }
    if (action === "listMonthlySales") {
      return res.status(200).json({ ok: true, months: await listMonthlySales(body) });
    }
    if (action === "rebuildMonthlySales") {
      return res.status(200).json({ ok: true, months: await rebuildMonthlySales() });
    }
    if (action === "listAppointments") {
      return res.status(200).json({ ok: true, appointments: await listAppointments() });
    }
    if (action === "listNewClientBookings") {
      return res.status(200).json({ ok: true, appointments: await listNewClientBookings() });
    }
    if (action === "markAppointmentsSeen") {
      return res.status(200).json({ ok: true, marked: await markAppointmentsSeen(body) });
    }
    if (action === "addAppointment") {
      return res.status(200).json({ ok: true, appointment: await addAppointment(body) });
    }
    if (action === "updateAppointment") {
      return res.status(200).json({ ok: true, appointment: await updateAppointment(body) });
    }
    if (action === "deleteAppointment") {
      return res.status(200).json({ ok: true, deletedId: await deleteAppointment(body) });
    }
    if (action === "listExpenses") {
      const expenses = await listExpenses();
      return res.status(200).json({ ok: true, expenses, repairs: await repairSpendSummaries(expenses.map((e) => e.repairId)) });
    }
    if (action === "addExpense") {
      const expense = await addExpense(body);
      return res.status(200).json({ ok: true, expense, repairs: await repairSpendSummaries([expense.repairId]) });
    }
    if (action === "updateExpense") {
      const expense = await updateExpense(body);
      return res.status(200).json({ ok: true, expense, repairs: await repairSpendSummaries([expense.repairId]) });
    }
    if (action === "addExpenseCollection") {
      return res.status(200).json({ ok: true, expense: await addExpenseCollection(body) });
    }
    if (action === "undoExpenseCollection") {
      return res.status(200).json({ ok: true, expense: await undoExpenseCollection(body) });
    }
    if (action === "getSupplierCost") {
      return res.status(200).json({ ok: true, ...(await getSupplierCost(body)) });
    }
    if (action === "setSupplierCost") {
      return res.status(200).json({ ok: true, ...(await setSupplierCost(body)) });
    }
    if (action === "deleteExpense") {
      return res.status(200).json({ ok: true, deletedId: await deleteExpense(body) });
    }
    if (action === "listPartsOrders") {
      return res.status(200).json({ ok: true, partsOrders: await forDevice(await listPartsOrders(), scrubPartsOrders) });
    }
    if (action === "addPartsOrder") {
      if (await accountingHidden()) stripSupplierFields(body);
      return res.status(200).json({ ok: true, partsOrder: await forDevice(await addPartsOrder(body), scrubPartsOrder) });
    }
    if (action === "updatePartsOrder") {
      // Without Accounting the supplier and cost can't be seen, so they can't
      // be changed either: what's stored is kept.
      if (await accountingHidden()) stripSupplierFields(body);
      return res.status(200).json({ ok: true, partsOrder: await forDevice(await updatePartsOrder(body), scrubPartsOrder) });
    }
    if (action === "deletePartsOrder") {
      return res.status(200).json({ ok: true, deletedId: await deletePartsOrder(body) });
    }
    if (action === "renamePartsShipment") {
      return res.status(200).json({ ok: true, shipment: await renamePartsShipment(body) });
    }
    // Collecting a shipment's cost back, or reading a supplier invoice, is
    // money and supplier detail: Accounting must be visible on this device.
    if ((action === "setPartsShipmentPaymentStatus" || action === "extractPartsOrderPdf") && await accountingHidden()) {
      return res.status(403).json({ ok: false, error: "This device doesn't have access to supplier costs. Ask the owner to allow Accounting in Settings → Devices." });
    }
    if (action === "setPartsShipmentPaymentStatus") {
      return res.status(200).json({ ok: true, shipment: await setPartsShipmentPaymentStatus(body) });
    }
    if (action === "extractPartsOrderPdf") {
      const pdfBase64 = String(body.pdfBase64 || "").trim();
      if (!pdfBase64) return res.status(200).json({ ok: false, error: "PDF data is required" });
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(pdfBase64)) {
        return res.status(200).json({ ok: false, error: "PDF data is invalid" });
      }
      if (Buffer.byteLength(pdfBase64, "base64") > 2.5 * 1024 * 1024) {
        return res.status(200).json({ ok: false, error: "That PDF is over 2.5MB — compress or split it." });
      }
      const extracted = await extractPartsFromPdf(pdfBase64);
      return res.status(200).json({ ok: true, ...extracted });
    }
    if (action === "listTicketNotes") {
      return res.status(200).json({ ok: true, notes: await listTicketNotes(body.ticketId) });
    }
    if (action === "listAllTicketNotes") {
      return res.status(200).json({ ok: true, notes: await listAllTicketNotes() });
    }
    if (action === "addTicketNote") {
      return res.status(200).json({ ok: true, notes: await addTicketNote(body) });
    }
    if (action === "updateTicketNote") {
      return res.status(200).json({ ok: true, notes: await updateTicketNote(body) });
    }
    if (action === "deleteTicketNote") {
      return res.status(200).json({ ok: true, notes: await deleteTicketNote(body) });
    }
    if (action === "listTicketDiagnostics") {
      return res.status(200).json({ ok: true, diagnostics: await listTicketDiagnostics() });
    }
    if (action === "getTicketDiagnostic") {
      return res.status(200).json({ ok: true, diagnostic: await getTicketDiagnostic(body.ticketId) });
    }
    if (action === "saveTicketDiagnostic") {
      return res.status(200).json({ ok: true, diagnostic: await saveTicketDiagnostic(body) });
    }
    if (action === "deleteTicketDiagnostic") {
      return res.status(200).json({ ok: true, deletedId: await deleteTicketDiagnostic(body) });
    }
    if (action === "listAgenda" || action === "listAgendaSuggestions") {
      const hidden = await effectiveHidden(deviceId, { managed: !!(await ownerPinSource()), userAgent: req.headers["user-agent"] });
      const owner = body.ownerPin && !(await checkOwnerPin(req, body.ownerPin, verifyOwnerPin));
      const canSeeMoney = !!owner || !hidden.includes("invoiceFigures");
      const params = { ...body, canSeeMoney };
      const data = action === "listAgenda" ? { items: await agendaFor(params) } : await agendaSuggestions(params);
      return res.status(200).json({ ok: true, canSeeMoney, ...data });
    }
    const agendaWrites = { addAgendaItem, updateAgendaItem, reorderAgenda, removeAgendaItem, fillAgenda: fillAgendaFromSuggestions, moveUnfinishedAgenda: moveUnfinished };
    if (Object.hasOwn(agendaWrites, action)) {
      const result = await agendaWrites[action](body);
      return res.status(200).json({ ok: true, ...(result && typeof result === "object" && !Array.isArray(result) ? { item: result } : {}) });
    }
    // The Supplier Contact List tab (lib/supplier-contacts.js).
    if (action === "listSupplierContacts") return res.status(200).json({ ok: true, contacts: await listSupplierContacts({ query: body.query }) });
    if (action === "addSupplierContact") return res.status(200).json({ ok: true, contact: await addSupplierContact(body) });
    if (action === "updateSupplierContact") return res.status(200).json({ ok: true, contact: await updateSupplierContact(body) });
    if (action === "deleteSupplierContact") return res.status(200).json({ ok: true, deletedId: await deleteSupplierContact(body) });
    if (action === "listReminders") {
      return res.status(200).json({ ok: true, reminders: await listReminders() });
    }
    if (action === "addReminder") {
      return res.status(200).json({ ok: true, reminder: await addReminder(body) });
    }
    if (action === "updateReminder") {
      return res.status(200).json({ ok: true, reminder: await updateReminder(body) });
    }
    if (action === "listReminderNotes") {
      return res.status(200).json({ ok: true, notes: await listReminderNotes(body.reminderId) });
    }
    if (action === "addReminderNote") {
      return res.status(200).json({ ok: true, notes: await addReminderNote(body) });
    }
    if (action === "updateReminderNote") {
      return res.status(200).json({ ok: true, notes: await updateReminderNote(body) });
    }
    if (action === "deleteReminderNote") {
      return res.status(200).json({ ok: true, notes: await deleteReminderNote(body) });
    }
    if (action === "deleteReminder") {
      return res.status(200).json({ ok: true, deletedId: await deleteReminder(body) });
    }
    // Expenses come out of Cash on hand (lib/expenses.js): what isn't yet, and
    // the button that brings older expenses in.
    if (action === "getExpenseCashSync") {
      return res.status(200).json({ ok: true, ...(await expenseCashSyncStatus()) });
    }
    if (action === "syncExpensesToCash") {
      return res.status(200).json({ ok: true, ...(await syncExpensesToCash()) });
    }
    // Accounting → Cash count: opening and end-of-day counts of the cash drawer.
    if (action === "listCashCounts") {
      const [counts, spend] = await Promise.all([
        cashCountDays({ from: body.from, to: body.to, days: body.days }),
        heldMoney.spendableMoney(),
      ]);
      return res.status(200).json({ ok: true, ...counts, spend });
    }
    if (action === "saveCashCount") {
      return res.status(200).json({ ok: true, day: await saveCashCount(body) });
    }
    if (action === "deleteCashCount") {
      return res.status(200).json({ ok: true, removed: await deleteCashCount(body) });
    }
    // Accounting → Custom orders (money held for a customer's order) and
    // Staff cash (cash handed to staff, and the change to collect back).
    if (action === "listCustomOrders") return res.status(200).json({ ok: true, ...(await heldMoney.listCustomOrders()) });
    if (action === "listCustomOrderRepairs") return res.status(200).json({ ok: true, repairs: await heldMoney.customOrderRepairs() });
    if (action === "dismissCustomOrderSuggestion") return res.status(200).json({ ok: true, ...(await heldMoney.dismissCustomOrderSuggestion(body)) });
    if (action === "listCashAdvances") return res.status(200).json({ ok: true, ...(await heldMoney.listCashAdvances()) });
    if (action === "listUnlinkedCashExpenses") return res.status(200).json({ ok: true, expenses: await heldMoney.unlinkedCashExpenses() });
    const orderWrites = {
      addCustomOrder: heldMoney.addCustomOrder, updateCustomOrder: heldMoney.updateCustomOrder,
      payCustomOrderSupplier: heldMoney.payCustomOrderSupplier, refundCustomOrder: heldMoney.refundCustomOrder,
      closeCustomOrder: heldMoney.closeCustomOrder, reopenCustomOrder: heldMoney.reopenCustomOrder, removeCustomOrderEntry: heldMoney.removeCustomOrderEntry,
    };
    if (Object.hasOwn(orderWrites, action)) return res.status(200).json({ ok: true, order: await orderWrites[action](body) });
    if (action === "deleteCustomOrder") return res.status(200).json({ ok: true, deletedId: await heldMoney.deleteCustomOrder(body) });
    const advanceWrites = {
      addCashAdvance: heldMoney.addCashAdvance, updateCashAdvance: heldMoney.updateCashAdvance,
      addAdvanceReceipt: heldMoney.addAdvanceReceipt, unlinkAdvanceReceipt: heldMoney.unlinkAdvanceReceipt,
      addAdvanceReturn: heldMoney.addAdvanceReturn, undoAdvanceReturn: heldMoney.undoAdvanceReturn,
      writeOffAdvance: heldMoney.writeOffAdvance,
    };
    if (Object.hasOwn(advanceWrites, action)) return res.status(200).json({ ok: true, advance: await advanceWrites[action](body) });
    if (action === "deleteCashAdvance") return res.status(200).json({ ok: true, deletedId: await heldMoney.deleteCashAdvance(body) });
    if (action === "listBankTransactions") {
      return res.status(200).json({ ok: true, transactions: await listBankTransactions() });
    }
    if (action === "bankAccountSummary") {
      // With what's held for custom orders and out with staff, so the page
      // can say how much can actually be spent.
      const [summary, held] = await Promise.all([bankAccountSummary(), heldMoney.heldMoneySummary()]);
      return res.status(200).json({ ok: true, summary: { ...summary, held } });
    }
    if (action === "addBankTransaction") {
      return res.status(200).json({ ok: true, transaction: await addBankTransaction(body) });
    }
    if (action === "updateBankTransaction") {
      return res.status(200).json({ ok: true, transaction: await updateBankTransaction(body) });
    }
    if (action === "deleteBankTransaction") {
      return res.status(200).json({ ok: true, deletedId: await deleteBankTransaction(body) });
    }
    if (action === "addCashDepositToBank") {
      const { withdrawal, deposit } = await addCashDepositToBank(body);
      return res.status(200).json({ ok: true, withdrawal, deposit });
    }
    if (action === "accountSummary") {
      return res.status(200).json({ ok: true, summary: await accountSummary() });
    }
    // Parts check — the master device only (lib/parts-check.js).
    if (action === "partsCheckList" || action === "partsCheckOverview" || action === "recordPartsCheck" || action === "partsCheckCount") {
      if (!(await isMasterDevice(deviceId))) {
        return res.status(403).json({ ok: false, error: "Only the master device does parts checks. Set it in Settings → Devices (owner PIN)." });
      }
      // Just the number, for the Pending expenses tab badge: no details, so
      // no owner PIN needed to show it.
      if (action === "partsCheckCount") return res.status(200).json({ ok: true, count: await countPartsChecks() });
      // …and only with the owner PIN, so another person on the same browser
      // (e.g. a shared laptop login) can't confirm expenses.
      const ownerDenied = await checkOwnerPin(req, body.ownerPin, verifyOwnerPin);
      if (ownerDenied) return res.status(ownerDenied.status).json({ ok: false, error: ownerDenied.error });
      if (action === "partsCheckList") return res.status(200).json({ ok: true, tickets: await listPartsChecks() });
      if (action === "partsCheckOverview") return res.status(200).json({ ok: true, ...(await partsCheckOverview()) });
      const result = await recordPartsCheck(body);
      return res.status(200).json({ ok: true, ...result });
    }
    // Settings → Failed saves (team PIN, like every other action here).
    if (action === "listSaveFailures") {
      return res.status(200).json({ ok: true, failures: await listSaveFailures({ limit: body.limit }) });
    }
    // The app couldn't reach us when it tried to save (offline, timeout,
    // server error) and reports it now that it can. Records only.
    if (action === "reportClientSaveFailure") {
      const report = body.report && typeof body.report === "object" ? body.report : {};
      const recorded = await recordSaveFailure({
        route: String(report.route || "/api/intake"), method: "POST", action: String(report.action || ""),
        error: `${report.error || "No answer from the server"}${report.at ? ` (on the device at ${report.at})` : ""}`,
        body: report.body, source: "client", deviceId,
      });
      return res.status(200).json({ ok: true, recorded });
    }
    return res.status(200).json({ ok: false, error: "Unknown action: " + action });
  } catch (err) {
    // A save that threw leaves a lasting record (lib/save-failures.js). That
    // never changes what the caller gets back.
    if (!isReadAction(action)) {
      await recordSaveFailure({
        route: "/api/intake", method: req.method, action, error: err, body,
        deviceId: safeDeviceId(body.pin),
      });
    }
    return res.status(200).json({ ok: false, error: String((err && err.message) || err), ...(err?.code ? { code: err.code } : {}) });
  }
}

function safeDeviceId(pin) {
  try { return deviceIdForCredential(pin) || ""; } catch (_) { return ""; }
}

// A repair payment staff confirmed as cash or bank transfer is deposited to
// the Account tab automatically. Never fails the repair save — the repair is
// the record that matters; a failed deposit comes back so the UI can say so.
async function depositForRepair(ticket, method, amount) {
  try {
    const deposit = await depositRepairPayment({
      method,
      amount,
      ticketId: ticket.id,
      customerName: ticket.customerName,
      issues: ticket.issues,
      device: ticket.device,
    });
    if (deposit) await linkAccountEntry(ticket.id, deposit.id, deposit.amount).catch(() => {});
    return deposit ? { ok: true, deposit } : null;
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

// assets/intake.js posts with Content-Type: text/plain (to dodge a CORS
// preflight), so Vercel's automatic body parser hands us a raw string here
// instead of a parsed object — parse it ourselves, same as Code.gs's doPost
// already had to.
function readBody(req) {
  if (req.body == null) return {};
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  return req.body;
}
