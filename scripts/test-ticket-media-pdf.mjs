// Repairs take PDF files beside photos and videos: the upload endpoint accepts them
// (with their own 25MB cap), and the record keeps the file's name.
import { registerHooks } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";

const standin = new URL("./testing/neon-pglite.mjs", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(specifier === "@neondatabase/serverless" ? standin : specifier, context);
} });
process.env.DATABASE_URL = "pglite://memory";
process.env.INTAKE_PIN = "0000";
// Placeholder storage settings: presigning an upload URL is done locally, no network.
Object.assign(process.env, { R2_ACCOUNT_ID: "test", R2_ACCESS_KEY_ID: "test", R2_SECRET_ACCESS_KEY: "test", R2_BUCKET_NAME: "test-bucket", R2_PUBLIC_URL: "https://media.example.test" });

const { db } = await import("./testing/neon-pglite.mjs");
const { ensureSchema } = await import("../lib/db.js");
const migrations = new URL("../migrations/", import.meta.url);
const files = readdirSync(migrations).filter((file) => file.endsWith(".sql")).sort();
await db.exec(readFileSync(new URL(files[0], migrations), "utf8"));
await ensureSchema();
for (const file of files.slice(1)) await db.exec(readFileSync(new URL(file, migrations), "utf8"));
const { default: handler } = await import("../api/intake.js");

async function call(body) {
  let result;
  const response = { setHeader() {}, status() { return this; }, json(value) { result = value; return this; } };
  await handler({ method: "POST", headers: {}, body: JSON.stringify({ pin: "0000", ...body }) }, response);
  return result;
}
async function api(body) {
  const result = await call(body);
  assert.equal(result.ok, true, result.error);
  return result;
}
const { default: upload } = await import("../api/media-upload.js");
async function presign(body) {
  let status = 200, out;
  const res = { setHeader() {}, status(code) { status = code; return this; }, json(v) { out = v; return this; }, end() { return this; } };
  await upload({ method: "POST", headers: {}, body: JSON.stringify({ pin: "0000", ...body }) }, res);
  return { status, ...out };
}

const { ticket } = await api({ action: "add", customerName: "PDF Test", device: "iPad Air", issues: "Screen" });

// The upload endpoint: PDFs pass, with their own size limit; other documents still don't.
const ok = await presign({ ticketId: ticket.id, filename: "Supplier invoice.pdf", contentType: "application/pdf", size: 2 * 1024 * 1024 });
assert.equal(ok.status, 200, ok.error);
assert.match(ok.key, new RegExp(`^tickets/${ticket.id}/.+\\.pdf$`));
assert.ok(ok.uploadUrl && ok.url.startsWith("https://media.example.test/"));
const big = await presign({ ticketId: ticket.id, filename: "big.pdf", contentType: "application/pdf", size: 30 * 1024 * 1024 });
assert.equal(big.status, 400);
assert.match(big.error, /over 25MB/);
assert.equal((await presign({ ticketId: ticket.id, filename: "x.docx", contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: 1000 })).status, 400);
assert.equal((await presign({ ticketId: ticket.id, filename: "clip.mp4", contentType: "video/mp4", size: 40 * 1024 * 1024 })).status, 200, "videos keep their 50MB limit");

// Recorded as a PDF with its name; photos still work and have no name.
await api({ action: "addMedia", ticketId: ticket.id, url: ok.url, key: ok.key, type: "pdf", name: "Supplier invoice.pdf" });
await api({ action: "addMedia", ticketId: ticket.id, url: "https://media.example.test/p.jpg", key: "tickets/p.jpg", type: "photo" });
const { media } = await api({ action: "listMedia", ticketId: ticket.id });
assert.deepEqual(media.map((m) => [m.type, m.name]), [["pdf", "Supplier invoice.pdf"], ["photo", ""]]);

// Unknown kinds still fall back to photo, as before.
const odd = await api({ action: "addMedia", ticketId: ticket.id, url: "https://media.example.test/o", key: "tickets/o", type: "spreadsheet" });
assert.equal(odd.media.type, "photo");

console.log("ticket media PDF tests passed");
