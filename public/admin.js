const $ = (id) => document.getElementById(id);
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function money(cents) {
  const sign = cents < 0 ? "-" : ""; const abs = Math.abs(Math.round(cents || 0));
  return `${sign}$${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}
const STATUS_LABELS = {
  new: "New", confirmed: "Confirmed", checked_in: "Checked in", diagnosing: "Diagnosing",
  waiting_parts: "Waiting on parts", waiting_approval: "Waiting on approval", ready: "Ready for pickup",
  invoiced: "Invoiced", paid: "Paid", declined: "Declined", no_show: "No-show", archived: "Archived",
};
const EQUIPMENT_LABELS = { push_mower: "Push mower", riding_mower: "Riding mower", snow_blower: "Snow blower", trimmer_blower: "Trimmer / blower", generator: "Generator", other_service: "Other service" };
const isServiceJob = (job) => job.equipment_type === "other_service";
const SERVICE_TYPES = ["Small Engine Repair", "Snow Blower Tune-up / Repair", "Lawn Mowing", "Snow Removal", "Dog Sitting", "House Check-up", "Yard Cleanup", "Other"];
const PRESETS = [
  { description: "Diagnostic", qty: 1, unit_cents: 3000 },
  { description: "Labor (hours)", qty: 1, unit_cents: 4000 },
  { description: "Blade sharpening", qty: 1, unit_cents: 500 },
  { description: "Parts", qty: 1, unit_cents: 0 },
  { description: "Pickup / delivery", qty: 1, unit_cents: 0 },
  { description: "Discount", qty: 1, unit_cents: 0 },
];

let currentFilter = "active";
let currentJob = null;

async function api(path, options = {}) {
  const res = await fetch(path, { headers: { "content-type": "application/json" }, ...options });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { showLogin(); throw new Error("Not signed in."); }
  if (!res.ok || data.ok === false) throw new Error(data.error || "Request failed.");
  return data;
}
function showLogin() {
  $("login-screen").classList.remove("hidden");
  $("admin-screen").classList.add("hidden");
  $("detail-screen").classList.add("hidden");
  $("logout-btn").classList.add("hidden");
}
function toast(msg) {
  const t = $("toast"); t.textContent = "✓ " + msg; t.classList.remove("hidden");
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.add("hidden"), 2600);
}
function showAdmin() {
  $("login-screen").classList.add("hidden");
  $("admin-screen").classList.remove("hidden");
  $("detail-screen").classList.add("hidden");
  $("logout-btn").classList.remove("hidden");
}

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    await api("/api/admin/login", { method: "POST", body: JSON.stringify({ password: fd.get("password"), code: fd.get("code") }) });
    showAdmin(); loadJobs(); checkMfa();
  } catch (err) {
    const box = $("login-error"); box.textContent = err.message; box.classList.remove("hidden");
  }
});
$("logout-btn").addEventListener("click", async () => {
  await fetch("/api/admin/logout", { method: "POST" }).catch(() => {});
  showLogin();
});

$("filter-row").querySelectorAll(".choice").forEach((btn) => {
  btn.addEventListener("click", () => {
    $("filter-row").querySelectorAll(".choice").forEach((b) => b.classList.remove("selected"));
    btn.classList.add("selected");
    currentFilter = btn.dataset.filter;
    loadJobs();
  });
});

function daysAgo(iso) {
  const ms = Date.now() - Date.parse(iso);
  const d = Math.floor(ms / 86400000);
  return d <= 0 ? "today" : d === 1 ? "1 day" : `${d} days`;
}

async function loadJobs() {
  try {
    const health = await fetch("/api/admin/health").then((r) => r.json()).catch(() => ({}));
    const banner = $("sync-banner");
    if (health && health.sheets_configured === false) {
      banner.textContent = "Google Sheets sync is not connected yet. Jobs and invoices work; sheet rows will sync once it's set up (see README).";
      banner.classList.remove("hidden");
    } else banner.classList.add("hidden");

    const { jobs: allJobs, counts } = await api(`/api/admin/jobs?status=${encodeURIComponent(currentFilter)}`);
    const newBtn = document.querySelector('[data-filter="new"]');
    if (newBtn && counts) newBtn.textContent = counts.new ? `New (${counts.new})` : "New";
    const failed = allJobs.filter((j) => j.sync_status === "failed").length;
    if (failed && banner.classList.contains("hidden")) {
      banner.textContent = `⚠ ${failed} job(s) failed sheet sync. Open the job and tap Re-sync.`;
      banner.classList.remove("hidden");
    }
    const q = ($("job-search")?.value || "").toLowerCase().trim();
    const jobs = q ? allJobs.filter((j) => [j.customer_name, j.phone, j.brand, j.model, j.equipment_type, j.service_type, j.symptom, j.address, String(j.job_number)].join(" ").toLowerCase().includes(q)) : allJobs;
    const list = $("job-list");
    list.innerHTML = "";
    $("empty-msg").classList.toggle("hidden", jobs.length > 0);
    for (const job of jobs) {
      const stale = Date.now() - Date.parse(job.updated_at) > 5 * 86400000 && !["paid", "archived"].includes(job.status);
      const card = document.createElement("div");
      card.className = "job-card" + (stale ? " stale" : "");
      const pillClass = job.paid ? "paid" : job.invoice_issued_at ? "unpaid" : job.status;
      const pillText = job.paid ? "Paid" : job.invoice_issued_at ? "Unpaid" : (STATUS_LABELS[job.status] || job.status);
      card.innerHTML = `
        <div class="top"><span class="name">#${job.job_number} ${esc(job.customer_name)}</span>
        <span class="status-pill ${esc(pillClass)}">${esc(pillText)}</span></div>
        <div class="meta">${isServiceJob(job) ? esc(job.service_type) : `${esc(EQUIPMENT_LABELS[job.equipment_type] || job.equipment_type)} ${esc([job.brand, job.model].filter(Boolean).join(" "))}`}
        · ${esc(job.classification || job.symptom || "")}</div>
        <div class="meta">${esc(job.phone)} · ${isServiceJob(job) ? esc(job.address || "Service address not provided") : job.dropoff_pickup === "pickup" ? "Pickup" : "Drop-off"} · ${esc(job.preferred_window || "")} · updated ${daysAgo(job.updated_at)}${stale ? " ⚠ stale" : ""}
        ${job.total_cents ? " · " + money(job.total_cents) : ""}</div>
        <div class="card-actions">
          <button type="button" class="card-edit">✎ Edit</button>
          <button type="button" class="card-void">Void</button>
        </div>`;
      card.addEventListener("click", () => openJob(job.id));
      card.querySelector(".card-edit").addEventListener("click", (e) => { e.stopPropagation(); openJob(job.id); });
      const voidBtn = card.querySelector(".card-void");
      if (voidBtn) voidBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        if (!confirm(`Void #${job.job_number} ${job.customer_name}? Sheet row and invoice are cleared completely, Drive doc trashed, job archived.${job.paid ? " This job is marked PAID — voiding removes it from your records." : ""}`)) return;
        try { await api(`/api/admin/jobs/${job.id}`, { method: "PATCH", body: JSON.stringify({ void_invoice: true }) }); toast("Job voided"); loadJobs(); }
        catch (err) { alert(err.message); }
      });
      list.appendChild(card);
    }
  } catch (err) { /* login screen already shown on 401 */ }
}

let searchTimer = null;
$("job-search")?.addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(loadJobs, 250); });

$("new-job-btn").addEventListener("click", async () => {
  const name = prompt("Customer name:");
  if (!name) return;
  const phone = prompt("Phone (10 digits):");
  if (!phone) return;
  try {
    const { job } = await api("/api/admin/jobs", {
      method: "POST",
      body: JSON.stringify({ customer_name: name, phone, equipment_type: "push_mower" }),
    });
    openJob(job.id);
  } catch (err) { alert(err.message); }
});

async function openJob(id) {
  const { job } = await api(`/api/admin/jobs/${id}`);
  currentJob = job;
  renderDetail(job);
  $("admin-screen").classList.add("hidden");
  $("detail-screen").classList.remove("hidden");
  window.scrollTo(0, 0);
}
$("detail-back").addEventListener("click", () => { showAdmin(); loadJobs(); });

async function patchJob(body) {
  const { job, sync } = await api(`/api/admin/jobs/${currentJob.id}`, { method: "PATCH", body: JSON.stringify(body) });
  currentJob = job;
  renderDetail(job);
  if (sync && sync.status === "failed") alert("Saved, but Google Sheets sync failed: " + sync.error);
  return job;
}

function renderDetail(job) {
  const diag = (job.diagnostic || []).map((d) => `<li>${esc(d.question)} — <strong>${esc(d.answer)}</strong></li>`).join("");
  const smsBody = encodeURIComponent(
    isServiceJob(job)
      ? `Hi ${job.customer_name.split(" ")[0]}, this is Carter with Vincent's Fix & Fetch about your ${job.service_type} booking (#${job.job_number}). Can we confirm the details and timing?`
      : job.status === "ready" && job.total_cents > 0
        ? `Hi ${job.customer_name.split(" ")[0]}, this is Carter with Vincent's Fix & Fetch. Your ${EQUIPMENT_LABELS[job.equipment_type] || "equipment"} is ready. Total is ${money(job.total_cents)} (cash or check). When works for pickup?`
        : `Hi ${job.customer_name.split(" ")[0]}, this is Carter with Vincent's Fix & Fetch about your ${EQUIPMENT_LABELS[job.equipment_type] || "equipment"} booking (#${job.job_number}). When works for drop-off?`
  );
  const syncText = job.sync_status === "synced"
    ? `✓ Synced to Master Cashflow sheet (row ${job.sheet_row}, Invoice #${job.sheet_invoice_number})`
    : job.sync_status === "not_configured" ? "Google Sheets sync not connected yet."
    : job.sync_status === "failed" ? `⚠ Sheet sync failed: ${esc(job.sync_error || "")}`
    : "Sheet sync pending — issue the invoice or mark paid to sync.";

  $("detail-body").innerHTML = `
  <div class="detail-card">
    <h3>#${job.job_number} ${esc(job.customer_name)}
      <span class="status-pill ${job.paid ? "paid" : job.invoice_issued_at ? "unpaid" : esc(job.status)}">${job.paid ? "Paid" : job.invoice_issued_at ? "Unpaid" : esc(STATUS_LABELS[job.status] || job.status)}</span></h3>
    <dl class="kv">
      <dt>Phone</dt><dd>${esc(job.phone)}</dd>
      ${job.email ? `<dt>Email</dt><dd>${esc(job.email)}</dd>` : ""}
      ${job.town ? `<dt>Town</dt><dd>${esc(job.town)}</dd>` : ""}
      ${isServiceJob(job)
        ? `<dt>Service</dt><dd>${esc(job.service_type)}</dd>
      ${job.symptom ? `<dt>Specifications</dt><dd>${esc(job.symptom)}</dd>` : ""}
      <dt>Service address</dt><dd>${esc(job.address || "Not provided")} · ${esc(job.preferred_window || "")} · ${esc(job.urgency || "")}</dd>`
        : `<dt>Equipment</dt><dd>${esc(EQUIPMENT_LABELS[job.equipment_type] || job.equipment_type)} ${esc([job.brand, job.model].filter(Boolean).join(" "))}</dd>
      ${job.symptom ? `<dt>Symptom</dt><dd>${esc(job.symptom)}</dd>` : ""}
      ${job.classification ? `<dt>Classification</dt><dd>${esc(job.classification)}</dd>` : ""}
      <dt>Handoff</dt><dd>${job.dropoff_pickup === "pickup" ? "Pickup" : "Drop-off"} ${esc(job.address || "")} · ${esc(job.preferred_window || "")} · ${esc(job.urgency || "")}</dd>`}
      ${job.referred_by ? `<dt>Referred by</dt><dd>${esc(job.referred_by)}</dd>` : ""}
      ${job.customer_notes ? `<dt>Notes</dt><dd>${esc(job.customer_notes)}</dd>` : ""}
    </dl>
    ${diag ? `<p><strong>Diagnostic answers</strong></p><ul>${diag}</ul>` : ""}
    <div class="action-row">
      <a class="action-btn" href="tel:+1${esc(job.phone)}">Call</a>
      <a class="action-btn light" href="sms:+1${esc(job.phone)}?&body=${smsBody}">Text template</a>
    </div>
    <label>Status
      <select id="f-status">${Object.entries(STATUS_LABELS).map(([v, l]) => `<option value="${v}" ${job.status === v ? "selected" : ""}>${l}</option>`).join("")}</select>
    </label>
    <label>Service type (for cashflow sheet)
      <select id="f-service">${SERVICE_TYPES.map((s) => `<option ${job.service_type === s ? "selected" : ""}>${esc(s)}</option>`).join("")}</select>
    </label>
    <div class="two-col">
      <label>Customer name<input id="f-name" value="${esc(job.customer_name)}"></label>
      <label>Phone<input id="f-phone" value="${esc(job.phone)}"></label>
    </div>
    <div class="two-col">
      <label>Email<input id="f-email" value="${esc(job.email || "")}"></label>
      <label>Town<input id="f-town" value="${esc(job.town || "")}"></label>
    </div>
    ${isServiceJob(job) ? "" : `<div class="two-col">
      <label>Brand<input id="f-brand" value="${esc(job.brand || "")}"></label>
      <label>Model<input id="f-model" value="${esc(job.model || "")}"></label>
    </div>`}
    <label>Diagnosis<textarea id="f-diagnosis" rows="2">${esc(job.diagnosis || "")}</textarea></label>
    <label>Work done<textarea id="f-work" rows="2">${esc(job.work_done || "")}</textarea></label>
    <label>Internal notes<textarea id="f-notes" rows="2">${esc(job.internal_notes || "")}</textarea></label>
    <div class="two-col">
      <label>Who did it
        <select id="f-who"><option ${job.who_did_it !== "Ringo (referral)" ? "selected" : ""}>Carter</option><option ${job.who_did_it === "Ringo (referral)" ? "selected" : ""}>Ringo (referral)</option></select>
      </label>
      <label>Referral fee $ <span class="optional">(Ringo jobs)</span>
        <input id="f-referral" type="number" step="0.01" min="0" value="${job.referral_fee_cents != null ? (job.referral_fee_cents / 100).toFixed(2) : ""}">
      </label>
    </div>
    <button id="save-job" class="primary-btn secondary" type="button">Save job details</button>
  </div>

  <div class="detail-card">
    <h3>Invoice ${job.sheet_invoice_number ? `#${job.sheet_invoice_number}` : job.invoice_issued_at ? "(number pending sync)" : "(not issued)"}</h3>
    <div class="preset-row">${PRESETS.map((p, i) => `<button type="button" class="preset" data-preset="${i}">+ ${esc(p.description)}</button>`).join("")}</div>
    <div id="line-items"></div>
    <button id="add-line" class="link-btn" type="button">+ Add line</button>
    <div class="total-row"><span>Total</span><span id="invoice-total">${money(job.total_cents)}</span></div>
    <div class="action-row">
      <button id="save-invoice" class="action-btn" type="button">Save invoice</button>
      ${job.invoice_issued_at ? `<button id="print-invoice" class="action-btn light" type="button">Print / PDF</button>` : `<button id="issue-invoice" class="action-btn light" type="button">Issue invoice</button>`}
    </div>
    <div class="paid-box">
      <label class="paid-check"><input type="checkbox" id="paid-check" ${job.paid ? "checked" : ""}> Paid</label>
      <label>Amount paid $ <span class="optional">(partial payments: enter what you received)</span>
        <input id="amount-paid" type="number" step="0.01" min="0" value="${job.amount_paid_cents != null ? (job.amount_paid_cents / 100).toFixed(2) : job.total_cents ? (job.total_cents / 100).toFixed(2) : ""}">
      </label>
      <div class="choice-row" id="pay-method">
        <button type="button" data-value="cash" class="choice ${job.payment_method !== "check" ? "selected" : ""}">Cash</button>
        <button type="button" data-value="check" class="choice ${job.payment_method === "check" ? "selected" : ""}">Check</button>
      </div>
      <p class="sync-line ${job.sync_status === "failed" ? "failed" : ""}">${job.sync_hold ? "⏸ Sheet export on hold — edits won't reach the cashflow sheet until you release it." : syncText}</p>
      <label class="paid-check"><input type="checkbox" id="sync-hold" ${job.sync_hold ? "checked" : ""}> Hold sheet export</label>
      ${job.invoice_issued_at ? `<button id="retry-sync" class="link-btn" type="button">Re-sync to sheet</button>` : ""}
      <div class="sheet-preview">
        <strong>Cashflow sheet row preview</strong>
        <div>${esc(job.customer_name)} · ${esc(job.service_type)} · ${money(job.paid && job.amount_paid_cents != null ? job.amount_paid_cents : job.total_cents)} · ${job.paid ? (job.payment_method === "check" ? "Check" : "Cash") : "Unpaid"} · ${esc(job.who_did_it)}</div>
      </div>
      ${job.invoice_doc_url ? `<p><a href="${esc(job.invoice_doc_url)}" target="_blank" rel="noopener">Open filled invoice doc in Drive</a></p>` : ""}
      ${job.invoice_issued_at ? `<button id="make-invoice-doc" class="link-btn" type="button">${job.invoice_doc_url ? "Regenerate invoice doc" : "Create filled invoice doc in Drive"}</button>` : ""}
      <div class="mileage-box">
        <strong>Mileage trips for this invoice</strong>
        ${(job.mileage_trips || []).length ? `<ul>${job.mileage_trips.map((t) => `<li>${esc(t.date)} — ${t.miles} mi ${esc(t.note || "")}</li>`).join("")}</ul>
        <div>Total: ${(job.mileage_trips || []).reduce((a, t) => a + t.miles, 0).toFixed(1)} mi</div>` : "<div>No trips logged yet.</div>"}
        <div class="two-col">
          <label>Trip miles<input id="mileage" type="number" step="0.1" min="0" placeholder="e.g. 12.4"></label>
          <label>Trip note<input id="mileage-note" placeholder="pickup, parts run…"></label>
        </div>
        <button id="save-mileage" class="link-btn" type="button">+ Log trip to Deductions sheet</button>
      </div>
      ${job.invoice_issued_at ? `<button id="void-invoice" class="link-btn danger" type="button">Void invoice (job fell through)</button>` : ""}
    </div>
  </div>
  <div id="invoice-print-area"></div>`;

  // line items editor
  const itemsBox = $("line-items");
  function addLineRow(item = { description: "", qty: 1, unit_cents: 0 }) {
    const row = document.createElement("div");
    row.className = "line-item";
    row.innerHTML = `
      <input class="li-desc" placeholder="Description" value="${esc(item.description)}">
      <input class="li-qty" type="number" step="0.25" min="0" value="${item.qty}" aria-label="Quantity">
      <input class="li-price" type="number" step="0.01" value="${(item.unit_cents / 100).toFixed(2)}" aria-label="Unit price dollars">
      <span class="li-amount">${money(Math.round(item.qty * item.unit_cents))}</span>
      <button type="button" class="remove" aria-label="Remove line">×</button>`;
    row.querySelector(".remove").addEventListener("click", () => { row.remove(); updateTotal(); });
    row.querySelectorAll("input").forEach((input) => input.addEventListener("input", updateTotal));
    itemsBox.appendChild(row);
  }
  function collectItems() {
    return [...itemsBox.querySelectorAll(".line-item")].map((row) => ({
      description: row.querySelector(".li-desc").value.trim(),
      qty: Number(row.querySelector(".li-qty").value) || 0,
      unit_cents: Math.round((Number(row.querySelector(".li-price").value) || 0) * 100),
    })).filter((i) => i.description);
  }
  function updateTotal() {
    for (const row of itemsBox.querySelectorAll(".line-item")) {
      const qty = Number(row.querySelector(".li-qty").value) || 0;
      const price = Math.round((Number(row.querySelector(".li-price").value) || 0) * 100);
      row.querySelector(".li-amount").textContent = money(Math.round(qty * price));
    }
    const total = collectItems().reduce((sum, i) => sum + Math.round(i.qty * i.unit_cents), 0);
    $("invoice-total").textContent = money(total);
  }
  (job.line_items && job.line_items.length ? job.line_items : []).forEach(addLineRow);
  $("add-line").addEventListener("click", () => addLineRow());
  document.querySelectorAll("[data-preset]").forEach((btn) =>
    btn.addEventListener("click", () => { addLineRow({ ...PRESETS[Number(btn.dataset.preset)] }); updateTotal(); }));

  $("save-job").addEventListener("click", async () => {
    try {
      await patchJob({
        status: $("f-status").value, service_type: $("f-service").value,
        customer_name: $("f-name").value, phone: $("f-phone").value,
        email: $("f-email").value, town: $("f-town").value,
        brand: $("f-brand")?.value || "", model: $("f-model")?.value || "",
        diagnosis: $("f-diagnosis").value, work_done: $("f-work").value,
        internal_notes: $("f-notes").value, who_did_it: $("f-who").value,
        referral_fee_cents: $("f-referral").value === "" ? null : Math.round(Number($("f-referral").value) * 100),
      });
      toast("Job details saved");
    } catch (err) { alert(err.message); }
  });
  $("save-invoice").addEventListener("click", async () => {
    try { await patchJob({ line_items: collectItems() }); toast("Invoice saved"); } catch (err) { alert(err.message); }
  });
  const issueBtn = $("issue-invoice");
  if (issueBtn) issueBtn.addEventListener("click", async () => {
    try { await patchJob({ line_items: collectItems(), issue_invoice: true }); toast("Invoice issued"); } catch (err) { alert(err.message); }
  });
  const printBtn = $("print-invoice");
  if (printBtn) printBtn.addEventListener("click", () => printInvoice(currentJob));
  const retryBtn = $("retry-sync");
  if (retryBtn) retryBtn.addEventListener("click", async () => {
    try { await patchJob({ sync_now: true }); } catch (err) { alert(err.message); }
  });
  $("sync-hold").addEventListener("change", async (e) => {
    try { await patchJob({ sync_hold: e.target.checked }); } catch (err) { alert(err.message); }
  });
  const docBtn = $("make-invoice-doc");
  if (docBtn) docBtn.addEventListener("click", async () => {
    try {
      const { job: updated } = await api(`/api/admin/jobs/${currentJob.id}`, { method: "PATCH", body: JSON.stringify({ create_invoice_doc: true, force_invoice_doc: true }) });
      currentJob = updated; renderDetail(updated);
      if (!updated.invoice_doc_url) alert("Invoice doc was not created. Check sheet sync setup.");
    } catch (err) { alert(err.message); }
  });

  $("save-mileage").addEventListener("click", async () => {
    try { await patchJob({ add_mileage_trip: { miles: Number($("mileage").value) || 0, note: $("mileage-note").value } }); }
    catch (err) { alert(err.message); }
  });
  const voidBtn = $("void-invoice");
  if (voidBtn) voidBtn.addEventListener("click", async () => {
    if (!confirm("Void this invoice? The cashflow sheet row clears, the Drive invoice doc goes to trash, and the job archives.")) return;
    try { await patchJob({ void_invoice: true }); showAdmin(); loadJobs(); }
    catch (err) { alert(err.message); }
  });
  let payMethod = job.payment_method === "check" ? "check" : "cash";
  $("pay-method").querySelectorAll(".choice").forEach((btn) => {
    btn.addEventListener("click", async () => {
      payMethod = btn.dataset.value;
      $("pay-method").querySelectorAll(".choice").forEach((b) => b.classList.remove("selected"));
      btn.classList.add("selected");
      if ($("paid-check").checked) {
        try { await patchJob({ paid: true, payment_method: payMethod, line_items: collectItems() }); } catch (err) { alert(err.message); }
      }
    });
  });
  $("paid-check").addEventListener("change", async (e) => {
    const amountPaid = Math.round((Number($("amount-paid").value) || 0) * 100);
    if (e.target.checked && !confirm(`Mark paid: ${money(amountPaid)} by ${payMethod}? This syncs to the cashflow sheet.`)) {
      e.target.checked = false; return;
    }
    try {
      await patchJob({ paid: e.target.checked, payment_method: payMethod, amount_paid_cents: amountPaid || undefined, line_items: collectItems() });
    } catch (err) { alert(err.message); e.target.checked = !e.target.checked; }
  });
}

function printInvoice(job) {
  const items = (job.line_items || []).map((i) =>
    `<tr><td>${esc(i.description)}</td><td class="num">${i.qty}</td><td class="num">${money(i.unit_cents)}</td><td class="num">${money(i.line_total_cents)}</td></tr>`).join("");
  $("invoice-print-area").innerHTML = `
  <div class="invoice-sheet">
    <h2>Vincent's Fix &amp; Fetch</h2>
    <p>Small-engine repair · Topeka, Kansas · (785) 414-0242</p>
    <p><strong>Invoice ${job.sheet_invoice_number ? "#" + job.sheet_invoice_number : "(pending)"}</strong> · Job #${job.job_number} · ${new Date(job.invoice_issued_at || Date.now()).toLocaleDateString()}</p>
    <p>${esc(job.customer_name)} · ${esc(job.phone)}<br>
    ${esc(EQUIPMENT_LABELS[job.equipment_type] || job.equipment_type)} ${esc([job.brand, job.model].filter(Boolean).join(" "))}</p>
    ${job.work_done ? `<p><strong>Work done:</strong> ${esc(job.work_done)}</p>` : ""}
    <table><thead><tr><th>Description</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Amount</th></tr></thead>
    <tbody>${items}</tbody></table>
    <div class="total-row"><span>Total due</span><span>${money(job.total_cents)}</span></div>
    <p style="margin-top:18px"><span class="stamp ${job.paid ? "paid" : ""}">${job.paid ? "PAID" : "UNPAID"}</span></p>
    <p>Cash or check payable to Carter Vincent. Thank you!</p>
  </div>`;
  window.print();
}

// Boot: check existing session (cookie survives refresh), renew it, then load.
fetch("/api/admin/session").then(async (res) => {
  if (res.status === 401) { showLogin(); return; }
  showAdmin(); checkMfa(); loadJobs();
}).catch(() => { showAdmin(); loadJobs(); });
$("refresh-btn")?.addEventListener("click", async () => {
  // Poor connection must not kick Carter out: only an explicit 401 ends the session.
  let res = await fetch("/api/admin/session").catch(() => null);
  if (!res) res = await fetch("/api/admin/session").catch(() => null);
  if (res && res.status === 401) { showLogin(); return; }
  if (!res) { toast("Connection hiccup — still signed in, try again"); return; }
  await loadJobs(); toast("Refreshed");
});

// MFA setup prompt
async function checkMfa() {
  try {
    const res = await fetch("/api/admin/mfa"); const out = await res.json();
    const box = $("mfa-box");
    if (!out.ok) return;
    box.classList.remove("hidden");
    if (out.enabled) { box.textContent = "🔐 Authenticator MFA is ON for admin sign-in."; return; }
    box.innerHTML = '🔐 <strong>Turn on authenticator MFA</strong> to protect admin sign-in. <button id="mfa-start" class="link-btn" type="button">Set up</button>';
    $("mfa-start").addEventListener("click", async () => {
      const r = await fetch("/api/admin/mfa/setup", { method: "POST" }); const o = await r.json();
      box.innerHTML = `In your authenticator app add a key manually:<br><strong>${esc(o.secret)}</strong><br>
        <a href="${esc(o.otpauth)}">Or tap here on this phone</a><br>
        <label>Enter the 6-digit code <input id="mfa-code" inputmode="numeric"></label>
        <button id="mfa-confirm" class="link-btn" type="button">Confirm &amp; turn on</button> <span id="mfa-msg"></span>`;
      $("mfa-confirm").addEventListener("click", async () => {
        const r2 = await fetch("/api/admin/mfa/confirm", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: $("mfa-code").value }) });
        const o2 = await r2.json();
        if (!o2.ok) { $("mfa-msg").textContent = o2.error; return; }
        box.innerHTML = "✅ MFA is ON. Save these one-time recovery codes somewhere safe (screenshot/paper):<br><strong>" + o2.recovery_codes.join(" · ") + "</strong>";
      });
    });
  } catch (_) {}
}
