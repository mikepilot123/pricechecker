import { randomBytes } from "node:crypto";
import { sql } from "./db.js";

// The Supplier Contact List tab: who the shop buys from and how to reach them.
// Used by the tab (api/intake.js) and by Sorin (lib/orin/change-tools.js), so
// both follow the same rules. Removing a contact hides it (deleted_at) rather
// than erasing it, which is what lets Sorin's Undo bring it back.

export const CONTACT_FIELDS = ["company", "contactName", "phone", "whatsapp", "email", "website", "address", "supplies", "notes"];
const LIMITS = { company: 120, contactName: 120, phone: 40, whatsapp: 40, email: 200, website: 200, address: 300, supplies: 300, notes: 1000 };
const COLUMNS = { company: "company", contactName: "contact_name", phone: "phone", whatsapp: "whatsapp", email: "email", website: "website", address: "address", supplies: "supplies", notes: "notes" };

const text = (value) => String(value == null ? "" : value).trim().replace(/[ \t]+/g, " ");

function clean(field, value) {
  let out = text(value);
  if (field !== "notes") out = out.replace(/\s*\n+\s*/g, " ");
  if (out.length > LIMITS[field]) throw new Error(`${labelOf(field)} is too long (${LIMITS[field]} characters at most).`);
  if (field === "email" && out && !/^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/.test(out)) throw new Error(`"${out}" isn't a valid email address.`);
  return out;
}
const labelOf = (field) => ({ company: "Company", contactName: "Contact name", phone: "Phone", whatsapp: "WhatsApp", email: "Email", website: "Website", address: "Address", supplies: "What they supply", notes: "Notes" })[field] || field;

function rowToContact(row) {
  return {
    id: row.id,
    company: row.company || "",
    contactName: row.contact_name || "",
    phone: row.phone || "",
    whatsapp: row.whatsapp || "",
    email: row.email || "",
    website: row.website || "",
    address: row.address || "",
    supplies: row.supplies || "",
    notes: row.notes || "",
    created: row.created_at ? new Date(row.created_at).toISOString() : null,
    updated: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

const newId = () => "SC" + Date.now().toString(36).toUpperCase() + randomBytes(2).toString("hex").toUpperCase();

/** The contacts, A to Z by company. `query` keeps those whose details contain every word. */
export async function listSupplierContacts({ query = "" } = {}) {
  const rows = await sql`SELECT * FROM supplier_contacts WHERE deleted_at IS NULL ORDER BY lower(company), id`;
  const contacts = rows.map(rowToContact);
  const words = text(query).toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return contacts;
  return contacts.filter((c) => {
    const haystack = [c.id, ...CONTACT_FIELDS.map((f) => c[f]), c.phone.replace(/\D/g, ""), c.whatsapp.replace(/\D/g, "")].join(" ").toLowerCase();
    return words.every((w) => haystack.includes(w));
  });
}

export async function getSupplierContact(id) {
  const rows = await sql`SELECT * FROM supplier_contacts WHERE id = ${text(id)} AND deleted_at IS NULL`;
  if (!rows.length) throw new Error("Supplier contact not found: " + text(id));
  return rowToContact(rows[0]);
}

async function sameCompany(company, exceptId = "") {
  const rows = await sql`SELECT id FROM supplier_contacts WHERE deleted_at IS NULL AND lower(company) = ${company.toLowerCase()} AND id <> ${exceptId}`;
  return rows[0]?.id || "";
}

export async function addSupplierContact(p = {}) {
  const fields = Object.fromEntries(CONTACT_FIELDS.map((f) => [f, clean(f, p[f])]));
  if (!fields.company) throw new Error("A supplier contact needs a company name.");
  const clash = await sameCompany(fields.company);
  if (clash) throw new Error(`${fields.company} is already on the list (${clash}) — update that contact instead.`);
  const id = newId();
  await sql`
    INSERT INTO supplier_contacts (id, company, contact_name, phone, whatsapp, email, website, address, supplies, notes)
    VALUES (${id}, ${fields.company}, ${fields.contactName}, ${fields.phone}, ${fields.whatsapp}, ${fields.email}, ${fields.website}, ${fields.address}, ${fields.supplies}, ${fields.notes})
  `;
  return getSupplierContact(id);
}

/** Changes only the fields given (a field sent empty is cleared, except the company name). */
export async function updateSupplierContact(p = {}) {
  const id = text(p.id);
  if (!id) throw new Error("Supplier contact ID is required.");
  const current = await getSupplierContact(id);
  const next = { ...current };
  let changed = false;
  for (const field of CONTACT_FIELDS) {
    if (p[field] === undefined || p[field] === null) continue;
    next[field] = clean(field, p[field]);
    if (next[field] !== current[field]) changed = true;
  }
  if (!next.company) throw new Error("A supplier contact needs a company name.");
  if (next.company.toLowerCase() !== current.company.toLowerCase()) {
    const clash = await sameCompany(next.company, id);
    if (clash) throw new Error(`${next.company} is already on the list (${clash}).`);
  }
  if (!changed) return current;
  const updated = await sql`
    UPDATE supplier_contacts
    SET company = ${next.company}, contact_name = ${next.contactName}, phone = ${next.phone}, whatsapp = ${next.whatsapp},
        email = ${next.email}, website = ${next.website}, address = ${next.address}, supplies = ${next.supplies}, notes = ${next.notes},
        updated_at = now()
    WHERE id = ${id} AND deleted_at IS NULL RETURNING id
  `;
  if (!updated.length) throw new Error("That supplier contact was removed. Look it up again.");
  return getSupplierContact(id);
}

export async function deleteSupplierContact(p = {}) {
  const id = text(p.id);
  if (!id) throw new Error("Supplier contact ID is required.");
  const removed = await sql`UPDATE supplier_contacts SET deleted_at = now(), updated_at = now() WHERE id = ${id} AND deleted_at IS NULL RETURNING id`;
  if (!removed.length) throw new Error("Supplier contact not found: " + id);
  return id;
}

/** Brings a removed contact back (Sorin's Undo). Fails if its company has since been added again. */
export async function restoreSupplierContact(p = {}) {
  const id = text(p.id);
  const rows = await sql`SELECT * FROM supplier_contacts WHERE id = ${id} AND deleted_at IS NOT NULL`;
  if (!rows.length) throw new Error("That supplier contact isn't removed.");
  const clash = await sameCompany(rows[0].company);
  if (clash) throw new Error(`${rows[0].company} has been added to the list again since, so the removed one can't be restored.`);
  await sql`UPDATE supplier_contacts SET deleted_at = NULL, updated_at = now() WHERE id = ${id}`;
  return getSupplierContact(id);
}
