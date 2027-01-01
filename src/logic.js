// Pure logic shared by the Worker and Node tests. No platform APIs here.

export const EQUIPMENT_TYPES = ["push_mower", "riding_mower", "snow_blower", "trimmer_blower", "generator", "other_service"];
export const STATUSES = ["new", "confirmed", "checked_in", "diagnosing", "waiting_parts", "waiting_approval", "ready", "invoiced", "paid", "declined", "no_show", "archived"];
export const SERVICE_TYPES = ["Small Engine Repair", "Snow Blower Tune-up / Repair", "Lawn Mowing", "Snow Removal", "Dog Sitting", "House Check-up", "Yard Cleanup", "Other"];
export const OTHER_SERVICE_TYPES = SERVICE_TYPES.slice(2);

export function cleanStr(v, max = 200) {
  if (typeof v !== "string") return "";
  return v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

export function normalizePhone(v) {
  const digits = String(v || "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) return digits.slice(1);
  return digits;
}

export function validateBooking(body) {
  const errors = [];
  const b = {
    customer_name: cleanStr(body.customer_name, 80),
    phone: normalizePhone(body.phone),
    email: cleanStr(body.email, 120).toLowerCase(),
    town: cleanStr(body.town, 60),
    equipment_type: cleanStr(body.equipment_type, 40),
    brand: cleanStr(body.brand, 60),
    model: cleanStr(body.model, 60),
    symptom: cleanStr(body.symptom, 500),
    classification: cleanStr(body.classification, 60),
    service_type: cleanStr(body.service_type, 60) || "Small Engine Repair",
    dropoff_pickup: body.dropoff_pickup === "pickup" ? "pickup" : "dropoff",
    address: cleanStr(body.address, 200),
    preferred_window: cleanStr(body.preferred_window, 40),
    urgency: cleanStr(body.urgency, 40),
    referred_by: cleanStr(body.referred_by, 80),
    customer_notes: cleanStr(body.customer_notes, 1000),
    consent: body.consent === true,
    diagnostic: Array.isArray(body.diagnostic) ? body.diagnostic.slice(0, 30) : [],
  };
  if (b.customer_name.length < 2) errors.push("Please enter your name.");
  if (b.phone.length !== 10) errors.push("Please enter a 10-digit phone number.");
  if (b.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email)) errors.push("That email doesn't look right.");
  if (!EQUIPMENT_TYPES.includes(b.equipment_type)) errors.push("Please pick the equipment type.");
  if (b.equipment_type === "other_service") {
    // Other Services are not equipment repairs: never retain repair-only fields,
    // even if a stale form or direct API caller sends them.
    if (!OTHER_SERVICE_TYPES.includes(b.service_type)) errors.push("Please pick a service type.");
    b.brand = ""; b.model = ""; b.classification = ""; b.diagnostic = [];
    b.dropoff_pickup = "service";
    if (b.symptom.length < 3) errors.push("Please add the job specifications.");
    if (b.service_type !== "Other" && b.address.length < 8) errors.push("Please enter the service address.");
  } else {
    if (!SERVICE_TYPES.includes(b.service_type) || OTHER_SERVICE_TYPES.includes(b.service_type)) {
      b.service_type = b.equipment_type === "snow_blower" ? "Snow Blower Tune-up / Repair" : "Small Engine Repair";
    }
    if (b.dropoff_pickup === "pickup" && b.address.length < 8) errors.push("Please enter the pickup address.");
    if (b.dropoff_pickup !== "pickup") b.address = "";
  }
  if (!b.consent) errors.push("Please check the box so Carter can contact you about this job.");
  // Sanitize diagnostic answers: keep only short strings.
  b.diagnostic = b.diagnostic.map((d) => ({
    question: cleanStr(d && d.question, 200),
    answer: cleanStr(d && d.answer, 120),
  })).filter((d) => d.question && d.answer);
  return { ok: errors.length === 0, errors, value: b };
}

export function validateLineItems(items) {
  if (!Array.isArray(items)) return { ok: false, errors: ["Line items must be a list."], value: [], total_cents: 0 };
  const out = [];
  let total = 0;
  for (const it of items.slice(0, 30)) {
    const description = cleanStr(it && it.description, 120);
    const qty = Number(it && it.qty);
    const unit_cents = Math.round(Number(it && it.unit_cents));
    if (!description) continue;
    if (!Number.isFinite(qty) || qty <= 0 || qty > 1000) return { ok: false, errors: [`Quantity for "${description}" is not valid.`], value: [], total_cents: 0 };
    if (!Number.isFinite(unit_cents) || Math.abs(unit_cents) > 10000000) return { ok: false, errors: [`Price for "${description}" is not valid.`], value: [], total_cents: 0 };
    const line_total_cents = Math.round(qty * unit_cents);
    out.push({ description, qty, unit_cents, line_total_cents });
    total += line_total_cents;
  }
  if (total < 0) return { ok: false, errors: ["Invoice total can't be below $0. Reduce the discount."], value: [], total_cents: 0 };
  return { ok: true, errors: [], value: out, total_cents: total };
}

export function formatMoney(cents) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.round(cents));
  return `${sign}$${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

export function timingSafeEqual(a, b) {
  const sa = String(a || ""), sb = String(b || "");
  let diff = sa.length ^ sb.length;
  const len = Math.max(sa.length, sb.length);
  for (let i = 0; i < len; i++) diff |= (sa.charCodeAt(i % Math.max(sa.length, 1)) || 0) ^ (sb.charCodeAt(i % Math.max(sb.length, 1)) || 0);
  return diff === 0 && sa.length === sb.length && sa.length > 0;
}

// Sheet sync: build the Jobs-tab cell values for a job.
// Jobs columns: A Date(auto) B Customer C Service D Invoice#(auto) E Amount
// F Payment Method G Expense(auto) H Net(auto) I Who J Referral(auto)
// K Notes L Referral Fee Input
export function sheetRowValues(job) {
  const payment = (job.paid || (job.amount_paid_cents || 0) > 0) ? (job.payment_method === "check" ? "Check" : "Cash") : "Unpaid";
  const notesParts = [`App Job #${job.job_number}`, `sync:${job.sync_id}`];
  const equip = [job.brand, job.model].filter(Boolean).join(" ");
  if (equip) notesParts.push(equip);
  if (job.classification) notesParts.push(job.classification);
  return {
    B: job.customer_name,
    C: job.service_type || "Small Engine Repair",
    // Cashflow records money received: amount paid once paid, else total due.
    E: (((job.paid || (job.amount_paid_cents || 0) > 0) && job.amount_paid_cents != null ? job.amount_paid_cents : job.total_cents) || 0) / 100,
    F: payment,
    I: job.who_did_it === "Ringo (referral)" ? "Ringo (referral)" : "Carter",
    K: notesParts.join(" · "),
    L: job.who_did_it === "Ringo (referral)" && job.referral_fee_cents != null ? job.referral_fee_cents / 100 : "",
  };
}

export function findSyncRow(rows, syncId) {
  // rows: array of [B, K] values starting at sheet row 2. Returns sheet row or null.
  for (let i = 0; i < rows.length; i++) {
    const notes = String((rows[i] && rows[i][1]) || "");
    if (notes.includes(`sync:${syncId}`)) return i + 2;
  }
  return null;
}

export function firstEmptyRow(rows) {
  for (let i = 0; i < rows.length; i++) {
    const name = String((rows[i] && rows[i][0]) || "").trim();
    if (!name) return i + 2;
  }
  return rows.length + 2;
}
