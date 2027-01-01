// Node tests: logic units + diagnostic tree integrity + API end-to-end (in-process).
import assert from "node:assert";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { validateBooking, validateLineItems, sheetRowValues, findSyncRow, firstEmptyRow, timingSafeEqual } from "../src/logic.js";
import { TREES, EQUIPMENT } from "../public/diagnostic-tree.js";
import worker from "../src/worker.js";

let passed = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => { passed++; console.log("ok -", name); })
    .catch((e) => { console.error("FAIL -", name, "\n", e.message); process.exitCode = 1; });
}

// --- logic ---
await check("booking validation accepts good input", () => {
  const v = validateBooking({ customer_name: "Jane Doe", phone: "(785) 555-0123", equipment_type: "push_mower", consent: true });
  assert.equal(v.ok, true); assert.equal(v.value.phone, "7855550123");
});
await check("booking validation rejects bad phone / no consent / pickup without address", () => {
  assert.equal(validateBooking({ customer_name: "J", phone: "123", equipment_type: "push_mower", consent: true }).ok, false);
  assert.equal(validateBooking({ customer_name: "Jane", phone: "7855550123", equipment_type: "push_mower", consent: false }).ok, false);
  assert.equal(validateBooking({ customer_name: "Jane", phone: "7855550123", equipment_type: "push_mower", consent: true, dropoff_pickup: "pickup" }).ok, false);
});
await check("other-service booking drops repair-only fields and requires specs/address", () => {
  const v = validateBooking({
    customer_name: "Jane Doe", phone: "7855550123", equipment_type: "other_service",
    service_type: "Yard Cleanup", symptom: "Leaves and branches, average yard",
    address: "123 Main St", brand: "Toro", model: "22in", classification: "stale_fuel",
    diagnostic: [{ question: "Fuel?", answer: "Old" }], dropoff_pickup: "pickup", consent: true,
  });
  assert.equal(v.ok, true);
  assert.equal(v.value.brand, ""); assert.equal(v.value.model, "");
  assert.equal(v.value.classification, ""); assert.deepEqual(v.value.diagnostic, []);
  assert.equal(v.value.dropoff_pickup, "service");
  assert.equal(validateBooking({ customer_name: "Jane Doe", phone: "7855550123", equipment_type: "other_service", service_type: "Dog Sitting", consent: true }).ok, false);
  assert.equal(validateBooking({ customer_name: "Jane Doe", phone: "7855550123", equipment_type: "other_service", service_type: "Small Engine Repair", symptom: "Help", address: "123 Main St", consent: true }).ok, false);
});
await check("line items total in cents, discount allowed", () => {
  const v = validateLineItems([
    { description: "Diagnostic", qty: 1, unit_cents: 3000 },
    { description: "Labor", qty: 1.5, unit_cents: 4000 },
    { description: "Discount", qty: 1, unit_cents: -1000 },
  ]);
  assert.equal(v.ok, true); assert.equal(v.total_cents, 8000);
});
await check("sheet row values: paid cash, sync id in notes", () => {
  const v = sheetRowValues({ job_number: 101, sync_id: "abc", customer_name: "Jane", service_type: "Small Engine Repair", total_cents: 8500, paid: 1, payment_method: "cash", who_did_it: "Carter", brand: "Toro", model: "22in", classification: "stale_fuel" });
  assert.equal(v.E, 85); assert.equal(v.F, "Cash"); assert.ok(v.K.includes("sync:abc")); assert.equal(v.L, "");
});
await check("findSyncRow / firstEmptyRow", () => {
  const rows = [["Jane", "sync:aaa"], ["", ""], ["Bob", "sync:bbb"]];
  assert.equal(findSyncRow(rows, "bbb"), 4);
  assert.equal(findSyncRow(rows, "zzz"), null);
  assert.equal(firstEmptyRow(rows), 3);
});
await check("timingSafeEqual", () => {
  assert.equal(timingSafeEqual("secret", "secret"), true);
  assert.equal(timingSafeEqual("secret", "secrex"), false);
  assert.equal(timingSafeEqual("", ""), false);
});

// --- diagnostic trees ---
await check("all 5 trees: graph integrity, termination, safety outcomes", () => {
  assert.equal(EQUIPMENT.length, 5);
  for (const eq of EQUIPMENT) {
    const tree = TREES[eq.id];
    assert.ok(tree, eq.id);
    for (const [id, node] of Object.entries(tree.nodes)) {
      if (node.type === "check") {
        assert.ok(node.options.length >= 2, `${eq.id}/${id} options`);
        for (const o of node.options) assert.ok(tree.nodes[o.next], `${eq.id}/${id} -> ${o.next}`);
      } else {
        assert.ok(["resolved", "try_this", "book", "stop_book"].includes(node.outcome), `${eq.id}/${id} outcome`);
        if (node.outcome === "try_this") assert.ok(tree.nodes[node.next], `${eq.id}/${id} try_this next`);
        if (node.outcome === "book" || node.outcome === "stop_book") assert.ok(node.classification, `${eq.id}/${id} classification`);
      }
    }
    // every path terminates within 15 steps
    const walk = (id, depth) => {
      assert.ok(depth <= 15, `${eq.id} path too long`);
      const node = tree.nodes[id];
      if (node.type === "result" && node.outcome !== "try_this") return;
      if (node.type === "result") return walk(node.next, depth + 1);
      for (const o of node.options) walk(o.next, depth + 1);
    };
    walk(tree.start, 0);
  }
});

// --- API end-to-end with sqlite D1 shim ---
const db = new DatabaseSync(":memory:");
db.exec(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
class Stmt {
  constructor(sql) { this.sql = sql; this.args = []; }
  bind(...a) { this.args = a; return this; }
  async first() { return db.prepare(this.sql).get(...this.args) ?? null; }
  async all() { return { results: db.prepare(this.sql).all(...this.args) }; }
  async run() { db.prepare(this.sql).run(...this.args); return { success: true }; }
}
const env = { DB: { prepare: (s) => new Stmt(s) }, ADMIN_PASSWORD: "test123", SESSION_SECRET: "test-secret-at-least-16-chars" };
const call = (path, options = {}) => worker.fetch(new Request("http://x" + path, options), env);
const post = (path, body, headers = {}) => call(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

let cookie = "", jobId = "";
await check("health", async () => {
  const r = await call("/api/health"); assert.equal(r.status, 200);
});
await check("admin API blocked without login", async () => {
  const r = await call("/api/admin/jobs"); assert.equal(r.status, 401);
});
await check("booking creates job #101", async () => {
  const r = await post("/api/bookings", { customer_name: "Jane Doe", phone: "7855550123", equipment_type: "snow_blower", consent: true, classification: "stale_fuel_suspected", diagnostic: [{ question: "Fuel?", answer: "Old" }] });
  const d = await r.json(); assert.equal(d.ok, true); assert.equal(d.job_number, 101);
});
await check("duplicate booking within 10 min returns same job", async () => {
  const r = await post("/api/bookings", { customer_name: "Jane Doe", phone: "7855550123", equipment_type: "snow_blower", consent: true });
  const d = await r.json(); assert.equal(d.job_number, 101); assert.equal(d.duplicate, true);
});
await check("honeypot creates nothing", async () => {
  const r = await post("/api/bookings", { customer_name: "Bot", phone: "7855559999", equipment_type: "generator", consent: true, website: "spam" });
  const d = await r.json(); assert.equal(d.job_number, 0);
});
await check("wrong password rejected, right password logs in", async () => {
  assert.equal((await post("/api/admin/login", { password: "nope" })).status, 401);
  const r = await post("/api/admin/login", { password: "test123" });
  assert.equal(r.status, 200);
  cookie = (r.headers.get("set-cookie") || "").split(";")[0];
  assert.ok(cookie.startsWith("ff_admin="));
});
await check("admin lists job, updates status + invoice + paid checkbox", async () => {
  const list = await (await call("/api/admin/jobs?status=active", { headers: { cookie } })).json();
  assert.equal(list.jobs.length, 1);
  jobId = list.jobs[0].id;
  const patch = (body) => call(`/api/admin/jobs/${jobId}`, { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
  let d = await (await patch({ status: "diagnosing", diagnosis: "Stale fuel, carb gummed" })).json();
  assert.equal(d.job.status, "diagnosing");
  d = await (await patch({ line_items: [{ description: "Diagnostic", qty: 1, unit_cents: 3000 }, { description: "Labor", qty: 1, unit_cents: 4000 }, { description: "Parts", qty: 1, unit_cents: 1500 }], issue_invoice: true })).json();
  assert.equal(d.job.total_cents, 8500);
  assert.ok(d.job.invoice_issued_at);
  assert.equal(d.sync.status, "not_configured"); // no Google creds in test env
  d = await (await patch({ paid: true, payment_method: "cash" })).json();
  assert.equal(d.job.paid, 1); assert.equal(d.job.status, "paid"); assert.equal(d.job.amount_paid_cents, 8500);
  d = await (await patch({ paid: false })).json();
  assert.equal(d.job.paid, 0); assert.equal(d.job.status, "invoiced");
});
await check("paid with no total rejected", async () => {
  const created = await (await post("/api/admin/jobs", { customer_name: "Bob", phone: "7855550000", equipment_type: "push_mower" }, { cookie })).json();
  const r = await call(`/api/admin/jobs/${created.job.id}`, { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ paid: true, payment_method: "cash" }) });
  assert.equal(r.status, 400);
});
await check("invalid status rejected; unknown job 404", async () => {
  const r = await call(`/api/admin/jobs/${jobId}`, { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ status: "hacked" }) });
  assert.equal(r.status, 400);
  const r2 = await call(`/api/admin/jobs/00000000-0000-0000-0000-000000000000`, { headers: { cookie } });
  assert.equal(r2.status, 404);
});

await check("negative invoice total rejected", () => {
  const v = validateLineItems([{ description: "Labor", qty: 1, unit_cents: 1000 }, { description: "Discount", qty: 1, unit_cents: -5000 }]);
  assert.equal(v.ok, false);
});
await check("sheet values keep formula-like name as plain text value", () => {
  const v = sheetRowValues({ job_number: 1, sync_id: "x", customer_name: "=IMPORTXML(\"evil\")", service_type: "Small Engine Repair", total_cents: 100, paid: 0, who_did_it: "Carter" });
  assert.equal(v.B, "=IMPORTXML(\"evil\")"); // written with RAW in worker.js, so it stays text
});
await check("admin fails closed without SESSION_SECRET", async () => {
  const noSecretEnv = { DB: env.DB, ADMIN_PASSWORD: "test123" };
  const forged = await worker.fetch(new Request("http://x/api/admin/jobs", { headers: { cookie: "ff_admin=admin.1.9999999999999.deadbeef" } }), noSecretEnv);
  assert.equal(forged.status, 401);
  const login = await worker.fetch(new Request("http://x/api/admin/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test123" }) }), noSecretEnv);
  assert.equal(login.status, 503);
});
await check("Access email header alone does not grant admin", async () => {
  const r = await call("/api/admin/jobs", { headers: { "cf-access-authenticated-user-email": "carter@example.com" } });
  assert.equal(r.status, 401);
});
await check("status=paid via status field rejected; $0 invoice issue rejected", async () => {
  const created = await (await post("/api/admin/jobs", { customer_name: "Carol", phone: "7855551111", equipment_type: "generator" }, { cookie })).json();
  const patch = (body) => call(`/api/admin/jobs/${created.job.id}`, { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await patch({ status: "paid" })).status, 400);
  assert.equal((await patch({ issue_invoice: true })).status, 400);
  const d = await (await patch({ sync_now: true })).json();
  assert.equal(d.sync, null); // un-issued job never reserves a sheet row
});

await check("other-service API booking stores service specs/address, no equipment details", async () => {
  const r = await post("/api/bookings", {
    customer_name: "Service Tester", phone: "7855552222", equipment_type: "other_service",
    service_type: "House Check-up", symptom: "Away Jan 10-14; mail and plants",
    address: "456 Oak St", brand: "Should Drop", model: "Nope", consent: true,
  });
  const d = await r.json(); assert.equal(d.ok, true);
  const list = await (await call("/api/admin/jobs?status=all", { headers: { cookie } })).json();
  const job = list.jobs.find((j) => j.job_number === d.job_number);
  assert.equal(job.service_type, "House Check-up");
  assert.equal(job.symptom, "Away Jan 10-14; mail and plants");
  assert.equal(job.address, "456 Oak St");
  assert.equal(job.brand, null); assert.equal(job.model, null);
  assert.equal(job.dropoff_pickup, "service");
});

console.log(`\n${passed} checks passed${process.exitCode ? " (with failures)" : ""}`);
