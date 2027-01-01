// Vincent's Fix & Fetch OS — Cloudflare Worker API
// Public: diagnostic booking intake. Admin: job tracker / invoice / sheet sync.
// Secrets (wrangler secret put): ADMIN_PASSWORD, SESSION_SECRET,
//   TURNSTILE_SECRET (optional), GOOGLE_SERVICE_ACCOUNT_JSON (optional),
//   RESEND_API_KEY (optional)
// Vars: ADMIN_EMAIL (Cloudflare Access allowlist), ALERT_EMAIL, SHEET_ID,
//   BUSINESS_PHONE, DISABLE_PASSWORD_LOGIN ("1" when Access is enforced)

import { validateBooking, validateLineItems, cleanStr, timingSafeEqual, sheetRowValues, findSyncRow, firstEmptyRow, STATUSES, SERVICE_TYPES, formatMoney, normalizePhone, EQUIPMENT_TYPES } from "./logic.js";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
  "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'",
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...extraHeaders } });
}
function err(message, status = 400) { return json({ ok: false, error: message }, status); }
function nowIso() { return new Date().toISOString(); }
function uuid() { return crypto.randomUUID(); }

async function readJson(request) {
  const len = Number(request.headers.get("content-length") || 0);
  if (len > 65536) throw new Error("Request too large.");
  const text = await request.text();
  if (text.length > 65536) throw new Error("Request too large.");
  if (!text) return {};
  let parsed;
  try { parsed = JSON.parse(text); } catch (_) { throw new Error("Invalid request."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid request.");
  return parsed;
}

// ---------- rate limiting (D1) ----------
async function rateLimit(env, key, max, windowMinutes) {
  const now = Date.now();
  const cutoff = new Date(now - windowMinutes * 60000).toISOString();
  // Atomic increment; resets the window when it has expired.
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (key, count, window_start) VALUES (?, 1, ?)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN window_start < ? THEN 1 ELSE count + 1 END,
       window_start = CASE WHEN window_start < ? THEN excluded.window_start ELSE window_start END
     RETURNING count`
  ).bind(key, new Date(now).toISOString(), cutoff, cutoff).first();
  if (Math.random() < 0.01) {
    await env.DB.prepare("DELETE FROM rate_limits WHERE window_start < ?")
      .bind(new Date(now - 7 * 86400000).toISOString()).run().catch(() => {});
  }
  return row.count <= max;
}
function clientIp(request) { return request.headers.get("cf-connecting-ip") || "local"; }

// ---------- admin auth ----------
async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function sessionSecretOk(env) {
  return typeof env.SESSION_SECRET === "string" && env.SESSION_SECRET.length >= 16;
}
async function makeSessionCookie(env) {
  const exp = Date.now() + 8 * 3600 * 1000;
  const payload = `admin.${env.SESSION_VERSION || "1"}.${exp}`;
  const sig = await hmacHex(env.SESSION_SECRET, payload);
  return `ff_admin=${payload}.${sig}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=28800`;
}

// Cloudflare Access: verify the signed JWT, never trust the plain email header
// (it can be spoofed by anyone who reaches the Worker outside Access).
let accessCertsCache = { keys: null, exp: 0 };
async function verifyAccessJwt(request, env) {
  if (!env.CF_ACCESS_TEAM_DOMAIN || !env.CF_ACCESS_AUD || !env.ADMIN_EMAIL) return false;
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const b64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
  let header, payload;
  try {
    header = JSON.parse(new TextDecoder().decode(b64url(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(b64url(parts[1])));
  } catch (_) { return false; }
  if (payload.exp * 1000 < Date.now()) return false;
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.includes(env.CF_ACCESS_AUD)) return false;
  if (!payload.email || !timingSafeEqual(String(payload.email).toLowerCase(), String(env.ADMIN_EMAIL).toLowerCase())) return false;
  if (!accessCertsCache.keys || accessCertsCache.exp < Date.now()) {
    const res = await fetch(`https://${env.CF_ACCESS_TEAM_DOMAIN}.cloudflareaccess.com/cdn-cgi/access/certs`);
    if (!res.ok) return false;
    accessCertsCache = { keys: (await res.json()).keys || [], exp: Date.now() + 3600000 };
  }
  const jwk = accessCertsCache.keys.find((k) => k.kid === header.kid);
  if (!jwk) return false;
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
}

async function isAdmin(request, env) {
  if (await verifyAccessJwt(request, env)) return true;
  if (env.DISABLE_PASSWORD_LOGIN === "1") return false; // Access-only mode kills old cookies too
  if (!sessionSecretOk(env)) return false; // fail closed, never a default secret
  const cookie = request.headers.get("cookie") || "";
  const match = cookie.match(/ff_admin=([^;]+)/);
  if (!match) return false;
  const parts = match[1].split(".");
  if (parts.length !== 4 || parts[0] !== "admin") return false;
  if (parts[1] !== String(env.SESSION_VERSION || "1")) return false;
  if (Number(parts[2]) < Date.now()) return false;
  const expected = await hmacHex(env.SESSION_SECRET, `admin.${parts[1]}.${parts[2]}`);
  return timingSafeEqual(parts[3], expected);
}

// ---------- Google Sheets sync ----------
let googleTokenCache = { token: null, exp: 0 };
async function googleAccessToken(env) {
  if (!env.GOOGLE_SERVICE_ACCOUNT_JSON) return null;
  if (googleTokenCache.token && googleTokenCache.exp > Date.now() + 60000) return googleTokenCache.token;
  const sa = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const now = Math.floor(Date.now() / 1000);
  const header = btoa(JSON.stringify({ alg: "RS256", typ: "JWT" })).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  const claim = btoa(JSON.stringify({
    iss: sa.client_email, scope: "https://www.googleapis.com/auth/spreadsheets",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
  })).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  const pem = sa.private_key.replace(/-----BEGIN PRIVATE KEY-----/, "").replace(/-----END PRIVATE KEY-----/, "").replace(/\s/g, "");
  const keyData = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", keyData, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${header}.${claim}`));
  const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${header}.${claim}.${sigB64}`,
  });
  const data = await res.json();
  if (!data.access_token) throw new Error("Google auth failed.");
  googleTokenCache = { token: data.access_token, exp: Date.now() + 3000 * 1000 };
  return data.access_token;
}

async function sheetsApi(env, path, options = {}) {
  const token = await googleAccessToken(env);
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${env.SHEET_ID}${path}`, {
    ...options,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Sheets API ${res.status}: ${(data.error && data.error.message) || "unknown"}`);
  return data;
}

// Apps Script webhook sync (preferred): a script bound to the one spreadsheet
// accepts row writes authenticated by a shared secret. No key file needed.
async function syncViaAppsScript(env, job) {
  const v = sheetRowValues(job);
  let res = await fetch(env.APPS_SCRIPT_URL, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ secret: env.APPS_SCRIPT_SECRET, sync_id: job.sync_id, values: v }),
    redirect: "manual",
  });
  // Apps Script answers POST with a 302 to a one-time result URL; GET it for JSON.
  if ([301, 302, 303].includes(res.status) && res.headers.get("location")) {
    res = await fetch(res.headers.get("location"));
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(`Apps Script sync failed: ${data.error || res.status}`);
  await env.DB.prepare("UPDATE jobs SET sheet_row=?, sheet_invoice_number=?, sync_status='synced', sync_error=NULL, synced_at=? WHERE id=?")
    .bind(data.row, data.invoice_number, nowIso(), job.id).run();
  return { status: "synced", row: data.row, invoice_number: data.invoice_number };
}

async function appsScriptCall(env, payload) {
  let res = await fetch(env.APPS_SCRIPT_URL, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ secret: env.APPS_SCRIPT_SECRET, ...payload }),
    redirect: "manual",
  });
  if ([301, 302, 303].includes(res.status) && res.headers.get("location")) {
    res = await fetch(res.headers.get("location"));
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(`Apps Script failed: ${data.error || res.status}`);
  return data;
}

async function createInvoiceDoc(env, job) {
  const items = JSON.parse(job.line_items_json || "[]");
  const data = await appsScriptCall(env, {
    action: "invoice",
    job: {
      job_number: job.job_number, invoice_number: job.sheet_invoice_number,
      customer_name: job.customer_name, phone: job.phone, address: job.address, town: job.town,
      equipment_type: job.equipment_type, brand: job.brand, model: job.model,
      work_done: job.work_done, diagnosis: job.diagnosis,
      line_items: items, total_cents: job.total_cents,
      paid: Boolean(job.paid), payment_method: job.payment_method,
      date: new Date().toLocaleDateString("en-US", { timeZone: "America/Chicago" }),
    },
  });
  if (data.url) {
    await env.DB.prepare("UPDATE jobs SET invoice_doc_url=? WHERE id=?").bind(data.url, job.id).run();
  }
  return data;
}

// Write/update the Jobs-tab row for a job. Idempotent via sync_id in Notes.
export async function syncJobToSheet(env, job) {
  if (env.APPS_SCRIPT_URL && env.APPS_SCRIPT_SECRET) {
    try { return await syncViaAppsScript(env, job); }
    catch (e) {
      await env.DB.prepare("UPDATE jobs SET sync_status='failed', sync_error=? WHERE id=?")
        .bind(String(e.message).slice(0, 300), job.id).run();
      return { status: "failed", error: String(e.message).slice(0, 300) };
    }
  }
  if (!env.GOOGLE_SERVICE_ACCOUNT_JSON || !env.SHEET_ID) {
    await env.DB.prepare("UPDATE jobs SET sync_status='not_configured', sync_error=NULL WHERE id=?").bind(job.id).run();
    return { status: "not_configured" };
  }
  try {
    // Always re-read the sheet: verify a stored row still belongs to this job
    // (rows may have been sorted/inserted/deleted), recover by sync_id, or
    // claim the first truly empty row. Formulas run to row 301.
    const data = await sheetsApi(env, `/values/${encodeURIComponent("Jobs!B2:K301")}`);
    const rawRows = data.values || [];
    const rows = rawRows.map((r) => [r[0] || "", r[9] || ""]); // B and K
    let row = findSyncRow(rows, job.sync_id);
    if (!row) {
      // Empty means B, C, E, F and K all blank (a manual partial row is not free).
      let empty = null;
      for (let i = 0; i < 300; i++) {
        const r = rawRows[i] || [];
        if (![r[0], r[1], r[3], r[4], r[9]].some((c) => String(c || "").trim())) { empty = i + 2; break; }
      }
      if (!empty) throw new Error("Jobs sheet is full (300 rows). Extend the sheet formulas, then retry sync.");
      row = empty;
      // Claim the row in D1 first; unique index prevents two jobs sharing a row.
      try {
        await env.DB.prepare("UPDATE jobs SET sheet_row=? WHERE id=?").bind(row, job.id).run();
      } catch (_) {
        throw new Error("Sheet row was just claimed by another sync. Retry sync.");
      }
    }
    const v = sheetRowValues(job);
    const updates = [
      { range: `Jobs!B${row}:C${row}`, values: [[v.B, v.C]] },
      { range: `Jobs!E${row}:F${row}`, values: [[v.E, v.F]] },
      { range: `Jobs!I${row}:I${row}`, values: [[v.I]] },
      { range: `Jobs!K${row}:L${row}`, values: [[v.K, v.L]] },
    ];
    // RAW: customer text can never become a live spreadsheet formula.
    await sheetsApi(env, "/values:batchUpdate", {
      method: "POST",
      body: JSON.stringify({ valueInputOption: "RAW", data: updates }),
    });
    const readBack = await sheetsApi(env, `/values/${encodeURIComponent(`Jobs!D${row}`)}`);
    const invoiceNumber = Number(readBack.values && readBack.values[0] && readBack.values[0][0]) || (row - 1);
    await env.DB.prepare("UPDATE jobs SET sheet_row=?, sheet_invoice_number=?, sync_status='synced', sync_error=NULL, synced_at=? WHERE id=?")
      .bind(row, invoiceNumber, nowIso(), job.id).run();
    return { status: "synced", row, invoice_number: invoiceNumber };
  } catch (e) {
    await env.DB.prepare("UPDATE jobs SET sync_status='failed', sync_error=? WHERE id=?").bind(String(e.message || e).slice(0, 300), job.id).run();
    return { status: "failed", error: String(e.message || e) };
  }
}

// ---------- email alert (optional) ----------
async function sendAlert(env, job) {
  if (!env.RESEND_API_KEY || !env.ALERT_EMAIL) return;
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        from: env.ALERT_FROM || "Vincent's Fix & Fetch <onboarding@resend.dev>",
        to: [env.ALERT_EMAIL],
        subject: `New booking #${job.job_number}: ${job.customer_name} — ${job.equipment_type === "other_service" ? job.service_type : job.equipment_type.replace(/_/g, " ")}`,
        text: job.equipment_type === "other_service"
          ? `New booking request.\n\nJob #${job.job_number}\n${job.customer_name} · ${job.phone}\nService: ${job.service_type}\nSpecifications: ${job.symptom || ""}\nService address: ${job.address || "(not provided)"}\n${job.preferred_window || ""} · ${job.urgency || ""}\n\nOpen your admin dashboard to confirm.`
          : `New booking request.\n\nJob #${job.job_number}\n${job.customer_name} · ${job.phone}\n${job.equipment_type.replace(/_/g, " ")} ${[job.brand, job.model].filter(Boolean).join(" ")}\nSymptom: ${job.symptom || "(from diagnostic)"}\nClassification: ${job.classification || "n/a"}\n${job.dropoff_pickup} · ${job.preferred_window || ""} · ${job.urgency || ""}\n\nOpen your admin dashboard to confirm.`,
      }),
    });
    if (!res.ok) await audit(env, "alert_failed", `job #${job.job_number} resend ${res.status}`);
  } catch (_) { /* alert failure never blocks booking */ }
}

// ---------- handlers ----------
async function handleBooking(request, env, ctx) {
  if (!(await rateLimit(env, `book:${clientIp(request)}`, 10, 60))) return err("Too many requests. Please call instead.", 429);
  const body = await readJson(request);
  if (body.website) return json({ ok: true, job_number: 0 }); // honeypot: silently accept, create nothing
  const { ok, errors, value: b } = validateBooking(body);
  if (!ok) return err(errors.join(" "), 400);
  if (env.TURNSTILE_SECRET) {
    const verify = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: env.TURNSTILE_SECRET, response: body.turnstile_token || "", remoteip: clientIp(request) }),
    }).then((r) => r.json()).catch(() => ({ success: false }));
    if (!verify.success) return err("Spam check failed. Please try again or call.", 400);
  }

  // Duplicate guard: same phone + equipment + symptom within 10 minutes.
  const since = new Date(Date.now() - 10 * 60000).toISOString();
  const dup = await env.DB.prepare("SELECT job_number FROM jobs WHERE phone=? AND equipment_type=? AND service_type=? AND COALESCE(symptom,'')=? AND COALESCE(brand,'')=? AND COALESCE(model,'')=? AND created_at>? ORDER BY created_at DESC LIMIT 1")
    .bind(b.phone, b.equipment_type, b.service_type, b.symptom || "", b.brand || "", b.model || "", since).first();
  if (dup) return json({ ok: true, job_number: dup.job_number, duplicate: true });

  const counter = await env.DB.prepare("UPDATE counters SET value = value + 1 WHERE name='job_number' RETURNING value").first();
  const job = {
    id: uuid(), job_number: counter.value, created_at: nowIso(), updated_at: nowIso(),
    status: "new", source: "web", ...b,
    diagnostic_json: JSON.stringify(b.diagnostic), sync_id: uuid(),
  };
  delete job.diagnostic; delete job.consent;
  await env.DB.prepare(`INSERT INTO jobs (id, job_number, created_at, updated_at, status, source, customer_name, phone, email, town,
    equipment_type, brand, model, symptom, classification, diagnostic_json, service_type, dropoff_pickup, address,
    preferred_window, urgency, referred_by, customer_notes, sync_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(job.id, job.job_number, job.created_at, job.updated_at, job.status, job.source, job.customer_name, job.phone,
      job.email || null, job.town || null, job.equipment_type, job.brand || null, job.model || null, job.symptom || null,
      job.classification || null, job.diagnostic_json, job.service_type, job.dropoff_pickup, job.address || null,
      job.preferred_window || null, job.urgency || null, job.referred_by || null, job.customer_notes || null, job.sync_id).run();
  if (ctx && ctx.waitUntil) ctx.waitUntil(sendAlert(env, job)); else await sendAlert(env, job);
  return json({ ok: true, job_number: job.job_number });
}

async function handleAdminLogin(request, env) {
  if (env.DISABLE_PASSWORD_LOGIN === "1") return err("Password login disabled. Use Cloudflare Access.", 403);
  if (!(await rateLimit(env, `login:${clientIp(request)}`, 5, 15))) return err("Too many attempts. Wait 15 minutes.", 429);
  const body = await readJson(request);
  if (!env.ADMIN_PASSWORD || !sessionSecretOk(env)) return err("Admin sign-in is not configured yet.", 503);
  if (!timingSafeEqual(String(body.password || ""), env.ADMIN_PASSWORD)) {
    await audit(env, "login_failed", clientIp(request));
    return err("Wrong password.", 401);
  }
  const mfaSecret = await getSetting(env, "mfa_secret");
  if (mfaSecret) {
    const code = String(body.code || "").trim();
    let okCode = await verifyTotp(mfaSecret, code);
    if (!okCode && code) { // recovery code
      const hashes = safeParse(await getSetting(env, "mfa_recovery"), []);
      const h = await sha256Hex(code.toUpperCase());
      const idx = hashes.indexOf(h);
      if (idx >= 0) { hashes.splice(idx, 1); await setSetting(env, "mfa_recovery", JSON.stringify(hashes)); okCode = true; }
    }
    if (!okCode) { await audit(env, "login_mfa_failed", clientIp(request)); return err("Enter the 6-digit code from your authenticator app.", 401); }
  }
  await audit(env, "login_ok", clientIp(request));
  return json({ ok: true }, 200, { "set-cookie": await makeSessionCookie(env) });
}

function publicJob(row) {
  if (!row) return null;
  return { ...row, diagnostic: safeParse(row.diagnostic_json, []), line_items: safeParse(row.line_items_json, []), mileage_trips: safeParse(row.mileage_trips_json, []) };
}
function safeParse(s, fallback) { try { return JSON.parse(s); } catch (_) { return fallback; } }

async function handleAdminJobs(request, env, url) {
  const status = url.searchParams.get("status");
  let rows;
  if (status && STATUSES.includes(status)) {
    const order = status === "new" ? "DESC" : "ASC";
    rows = (await env.DB.prepare(`SELECT * FROM jobs WHERE status=? ORDER BY updated_at ${order} LIMIT 500`).bind(status).all()).results;
  } else if (status === "active") {
    rows = (await env.DB.prepare("SELECT * FROM jobs WHERE status NOT IN ('paid','declined','no_show','archived') ORDER BY CASE WHEN status='new' THEN 0 ELSE 1 END, updated_at ASC LIMIT 500").all()).results;
  } else if (status === "unpaid") {
    rows = (await env.DB.prepare("SELECT * FROM jobs WHERE paid=0 AND invoice_issued_at IS NOT NULL ORDER BY updated_at ASC LIMIT 500").all()).results;
  } else {
    rows = (await env.DB.prepare("SELECT * FROM jobs ORDER BY updated_at DESC LIMIT 500").all()).results;
  }
  const counts = (await env.DB.prepare("SELECT status, COUNT(*) AS n FROM jobs GROUP BY status").all()).results;
  return json({ ok: true, jobs: rows.map(publicJob), counts });
}

async function handleAdminCreateJob(request, env) {
  const body = await readJson(request);
  body.consent = true;
  const { ok, errors, value: b } = validateBooking(body);
  if (!ok) return err(errors.join(" "), 400);
  const counter = await env.DB.prepare("UPDATE counters SET value = value + 1 WHERE name='job_number' RETURNING value").first();
  const id = uuid();
  await env.DB.prepare(`INSERT INTO jobs (id, job_number, created_at, updated_at, status, source, customer_name, phone, email, town,
    equipment_type, brand, model, symptom, classification, diagnostic_json, service_type, dropoff_pickup, address,
    preferred_window, urgency, referred_by, customer_notes, sync_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(id, counter.value, nowIso(), nowIso(), "confirmed", "admin", b.customer_name, b.phone, b.email || null, b.town || null,
      b.equipment_type, b.brand || null, b.model || null, b.symptom || null, b.classification || null, "[]", b.service_type,
      b.dropoff_pickup, b.address || null, b.preferred_window || null, b.urgency || null, b.referred_by || null,
      b.customer_notes || null, uuid()).run();
  const row = await env.DB.prepare("SELECT * FROM jobs WHERE id=?").bind(id).first();
  return json({ ok: true, job: publicJob(row) });
}

async function handleAdminUpdateJob(request, env, id) {
  const job = await env.DB.prepare("SELECT * FROM jobs WHERE id=?").bind(id).first();
  if (!job) return err("Job not found.", 404);
  const body = await readJson(request);
  const sets = [], binds = [];
  const set = (col, val) => { sets.push(`${col}=?`); binds.push(val); };

  if (body.status !== undefined) {
    if (!STATUSES.includes(body.status)) return err("Invalid status.");
    if (body.status === "paid" && body.paid !== true) return err("Use the Paid checkbox to mark a job paid.");
    if (job.paid && body.paid !== false && body.status !== "paid") return err("Uncheck Paid before changing this job's status.");
    set("status", body.status);
  }
  for (const field of ["internal_notes", "diagnosis", "work_done", "brand", "model", "town", "address", "preferred_window", "urgency", "referred_by", "symptom", "customer_notes", "classification"]) {
    if (body[field] !== undefined) set(field, cleanStr(body[field], 2000) || null);
  }
  if (body.customer_name !== undefined) {
    const name = cleanStr(body.customer_name, 120);
    if (name.length < 2) return err("Customer name is too short.");
    set("customer_name", name);
  }
  if (body.phone !== undefined) {
    const phone = normalizePhone(body.phone);
    if (phone.length !== 10) return err("Phone must be 10 digits.");
    set("phone", phone);
  }
  if (body.email !== undefined) set("email", cleanStr(body.email, 200) || null);
  if (body.equipment_type !== undefined && EQUIPMENT_TYPES.includes(body.equipment_type)) set("equipment_type", body.equipment_type);
  if (body.sync_hold !== undefined) set("sync_hold", body.sync_hold ? 1 : 0);
  if (body.service_type !== undefined && SERVICE_TYPES.includes(body.service_type)) set("service_type", body.service_type);
  if (body.who_did_it !== undefined) set("who_did_it", body.who_did_it === "Ringo (referral)" ? "Ringo (referral)" : "Carter");
  if (body.referral_fee_cents !== undefined) {
    const fee = body.referral_fee_cents === null ? null : Math.round(Number(body.referral_fee_cents));
    if (fee !== null && (!Number.isFinite(fee) || fee < 0 || fee > 10000000)) return err("Referral fee is not valid.");
    set("referral_fee_cents", fee);
  }

  let lineItemsChanged = false;
  if (body.line_items !== undefined) {
    const v = validateLineItems(body.line_items);
    if (!v.ok) return err(v.errors.join(" "));
    set("line_items_json", JSON.stringify(v.value));
    set("total_cents", v.total_cents);
    lineItemsChanged = true;
  }

  let issueInvoice = false;
  if (body.issue_invoice === true && !job.invoice_issued_at) {
    const total = lineItemsChanged ? binds[sets.indexOf("total_cents=?")] : job.total_cents;
    if (!total || total <= 0) return err("Add line items with a total above $0 before issuing the invoice.");
    set("invoice_issued_at", nowIso());
    if (!body.status) set("status", "invoiced");
    issueInvoice = true;
  }

  let paidChanged = false;
  if (body.paid !== undefined) {
    const paid = body.paid === true;
    if (paid) {
      const method = body.payment_method === "check" ? "check" : "cash";
      const total = lineItemsChanged ? binds[sets.indexOf("total_cents=?")] : job.total_cents;
      if (!total || total <= 0) return err("Add line items with a total before marking paid.");
      const amountPaid = body.amount_paid_cents != null ? Math.round(Number(body.amount_paid_cents)) : (job.amount_paid_cents != null ? job.amount_paid_cents : total);
      if (!Number.isFinite(amountPaid) || amountPaid <= 0 || amountPaid > 10000000) return err("Amount paid is not valid.");
      const fullyPaid = amountPaid >= total;
      set("paid", fullyPaid ? 1 : 0); set("payment_method", method);
      set("paid_at", fullyPaid ? nowIso() : null);
      set("amount_paid_cents", amountPaid);
      if (!job.invoice_issued_at && !issueInvoice) { set("invoice_issued_at", nowIso()); issueInvoice = true; }
      if (!body.status) set("status", fullyPaid ? "paid" : "invoiced");
    } else {
      set("paid", 0); set("payment_method", null); set("paid_at", null); set("amount_paid_cents", null);
      if (!body.status && job.status === "paid") set("status", "invoiced");
    }
    paidChanged = true;
  }

  if (!sets.length && body.void_invoice !== true && body.add_mileage_trip === undefined && body.mileage_miles === undefined && body.sync_now !== true && body.create_invoice_doc !== true) return err("Nothing to update.");
  if (!sets.includes("updated_at=?")) set("updated_at", nowIso());
  binds.push(id);
  await env.DB.prepare(`UPDATE jobs SET ${sets.join(", ")} WHERE id=?`).bind(...binds).run();
  const updated = await env.DB.prepare("SELECT * FROM jobs WHERE id=?").bind(id).first();

  const sheetFieldsChanged = ["service_type", "who_did_it", "referral_fee_cents", "brand", "model", "customer_name"]
    .some((f) => body[f] !== undefined);
  let sync = null;
  const holdReleased = body.sync_hold === false && job.sync_hold;
  if (updated.invoice_issued_at && !updated.sync_hold &&
      (issueInvoice || paidChanged || lineItemsChanged || sheetFieldsChanged || holdReleased || body.sync_now === true)) {
    sync = await syncJobToSheet(env, updated);
  } else if (updated.sync_hold) {
    sync = { status: "held" };
  }
  // Auto-fill the Drive invoice document when an invoice is issued (or on demand).
  let invoiceDoc = null;
  if ((issueInvoice || body.create_invoice_doc === true) && env.APPS_SCRIPT_URL && env.APPS_SCRIPT_SECRET &&
      !(updated.invoice_doc_url && body.force_invoice_doc !== true)) {
    invoiceDoc = await createInvoiceDoc(env, await env.DB.prepare("SELECT * FROM jobs WHERE id=?").bind(id).first())
      .catch((e) => ({ ok: false, error: String(e.message).slice(0, 200) }));
  }
  let voidResult = null;
  if (body.void_invoice === true) {
    if (env.APPS_SCRIPT_URL && env.APPS_SCRIPT_SECRET && (updated.sheet_row || updated.invoice_issued_at || updated.paid)) {
      voidResult = await appsScriptCall(env, { action: "void", sync_id: updated.sync_id, invoice_doc_url: updated.invoice_doc_url })
        .catch((e) => ({ ok: false, error: String(e.message).slice(0, 200) }));
      if (!voidResult.ok) return err("Void failed in sheet: " + voidResult.error);
    }
    await env.DB.prepare(`UPDATE jobs SET status='archived', paid=0, payment_method=NULL, paid_at=NULL,
      amount_paid_cents=NULL, invoice_issued_at=NULL,
      invoice_doc_url=NULL, sync_status='voided', updated_at=? WHERE id=?`).bind(nowIso(), id).run();
    await audit(env, "invoice_voided", `job #${updated.job_number}`);
  }
  let mileageResult = null;
  if (body.add_mileage_trip !== undefined) {
    const trip = body.add_mileage_trip || {};
    const miles = Number(trip.miles);
    if (!Number.isFinite(miles) || miles <= 0 || miles > 10000) return err("Trip mileage is not valid.");
    const fresh0 = await env.DB.prepare("SELECT * FROM jobs WHERE id=?").bind(id).first();
    const trips = safeParse(fresh0.mileage_trips_json, []);
    const entry = { id: uuid(), miles, note: cleanStr(trip.note, 120), date: cleanStr(trip.date, 20) || new Date().toISOString().slice(0, 10) };
    trips.push(entry);
    const totalMiles = trips.reduce((a, t) => a + t.miles, 0);
    await env.DB.prepare("UPDATE jobs SET mileage_trips_json=?, mileage_miles=?, updated_at=? WHERE id=?")
      .bind(JSON.stringify(trips), totalMiles, nowIso(), id).run();
    if (env.APPS_SCRIPT_URL && env.APPS_SCRIPT_SECRET) {
      mileageResult = await appsScriptCall(env, { action: "mileage", sync_id: entry.id, miles,
        reason: `Invoice #${fresh0.sheet_invoice_number || fresh0.job_number} · Job #${fresh0.job_number} · ${fresh0.customer_name}${entry.note ? " · " + entry.note : ""} · ${entry.date}` })
        .catch((e) => ({ ok: false, error: String(e.message).slice(0, 200) }));
    }
  }
  if (body.mileage_miles !== undefined) {
    const miles = Number(body.mileage_miles);
    if (!Number.isFinite(miles) || miles < 0 || miles > 10000) return err("Mileage is not valid.");
    await env.DB.prepare("UPDATE jobs SET mileage_miles=?, updated_at=? WHERE id=?").bind(miles, nowIso(), id).run();
    if (miles > 0 && env.APPS_SCRIPT_URL && env.APPS_SCRIPT_SECRET) {
      const fresh = await env.DB.prepare("SELECT * FROM jobs WHERE id=?").bind(id).first();
      mileageResult = await appsScriptCall(env, { action: "mileage", sync_id: fresh.sync_id, miles,
        reason: `Invoice #${fresh.sheet_invoice_number || fresh.job_number} · Job #${fresh.job_number} · ${fresh.customer_name}` })
        .catch((e) => ({ ok: false, error: String(e.message).slice(0, 200) }));
    }
  }
  await audit(env, "job_update", `job #${updated.job_number} fields=${Object.keys(body).join(",")}`);
  const final = await env.DB.prepare("SELECT * FROM jobs WHERE id=?").bind(id).first();
  return json({ ok: true, job: publicJob(final), sync, invoice_doc: invoiceDoc, void: voidResult, mileage: mileageResult, sheet_preview: sheetRowValues(final) });
}

// Idempotent self-migration so a fresh D1 works with zero manual setup.
const SCHEMA_STATEMENTS = [
  "CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL)",
  "INSERT OR IGNORE INTO counters (name, value) VALUES ('job_number', 100)",
  `CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY, job_number INTEGER NOT NULL UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'new', source TEXT NOT NULL DEFAULT 'web', customer_name TEXT NOT NULL,
    phone TEXT NOT NULL, email TEXT, town TEXT, equipment_type TEXT NOT NULL, brand TEXT, model TEXT,
    symptom TEXT, classification TEXT, diagnostic_json TEXT, service_type TEXT NOT NULL DEFAULT 'Small Engine Repair',
    dropoff_pickup TEXT NOT NULL DEFAULT 'dropoff', address TEXT, preferred_window TEXT, urgency TEXT,
    referred_by TEXT, customer_notes TEXT, internal_notes TEXT, diagnosis TEXT, work_done TEXT,
    line_items_json TEXT NOT NULL DEFAULT '[]', total_cents INTEGER NOT NULL DEFAULT 0, invoice_issued_at TEXT,
    paid INTEGER NOT NULL DEFAULT 0, payment_method TEXT, paid_at TEXT, amount_paid_cents INTEGER,
    who_did_it TEXT NOT NULL DEFAULT 'Carter', referral_fee_cents INTEGER, sheet_row INTEGER,
    sheet_invoice_number INTEGER, sync_id TEXT NOT NULL UNIQUE, sync_status TEXT NOT NULL DEFAULT 'pending',
    sync_error TEXT, synced_at TEXT)`,
  "CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status)",
  "CREATE INDEX IF NOT EXISTS idx_jobs_phone ON jobs(phone)",
  "CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at)",
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_sheet_row ON jobs(sheet_row) WHERE sheet_row IS NOT NULL",
  "CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, window_start TEXT NOT NULL)",
];
let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady || !env.DB) return;
  for (const stmt of SCHEMA_STATEMENTS) await env.DB.prepare(stmt).run();
  for (const alter of [
    "ALTER TABLE jobs ADD COLUMN sync_hold INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE jobs ADD COLUMN invoice_doc_url TEXT",
    "ALTER TABLE jobs ADD COLUMN mileage_miles REAL",
    "ALTER TABLE jobs ADD COLUMN mileage_trips_json TEXT NOT NULL DEFAULT '[]'",
    "CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, event TEXT NOT NULL, detail TEXT)",
  ]) { try { await env.DB.prepare(alter).run(); } catch (_) { /* already applied */ } }
  schemaReady = true;
}
async function audit(env, event, detail) {
  try { await env.DB.prepare("INSERT INTO audit_log (at, event, detail) VALUES (?,?,?)").bind(nowIso(), event, String(detail || "").slice(0, 300)).run(); } catch (_) {}
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path.startsWith("/api/")) await ensureSchema(env);
      if (path === "/api/health") return json({ ok: true, version: "1.0.0" });
      if (path === "/api/bookings" && request.method === "POST") return handleBooking(request, env, ctx);
      if (path === "/api/admin/login" && request.method === "POST") return handleAdminLogin(request, env);
      if (path === "/api/admin/session" && request.method === "GET") {
        if (!(await isAdmin(request, env))) return err("Not signed in.", 401);
        return json({ ok: true }, 200, { "set-cookie": await makeSessionCookie(env) }); // sliding 8h session
      }
      if (path === "/api/admin/mfa" && request.method === "GET") {
        if (!(await isAdmin(request, env))) return err("Not signed in.", 401);
        return json({ ok: true, enabled: !!(await getSetting(env, "mfa_secret")) });
      }
      if (path === "/api/admin/mfa/setup" && request.method === "POST") {
        if (!(await isAdmin(request, env))) return err("Not signed in.", 401);
        const secret = base32Encode(crypto.getRandomValues(new Uint8Array(20)));
        await setSetting(env, "mfa_pending", secret);
        return json({ ok: true, secret, otpauth: `otpauth://totp/Vincent's%20Fix%20%26%20Fetch:admin?secret=${secret}&issuer=Vincent's%20Fix%20%26%20Fetch` });
      }
      if (path === "/api/admin/mfa/confirm" && request.method === "POST") {
        if (!(await isAdmin(request, env))) return err("Not signed in.", 401);
        const body = await readJson(request);
        const pending = await getSetting(env, "mfa_pending");
        if (!pending || !(await verifyTotp(pending, body.code))) return err("That code didn't match. Try the current code.", 400);
        await setSetting(env, "mfa_secret", pending);
        await setSetting(env, "mfa_pending", "");
        const recovery = Array.from({ length: 8 }, () => base32Encode(crypto.getRandomValues(new Uint8Array(5))).slice(0, 8));
        await setSetting(env, "mfa_recovery", JSON.stringify(await Promise.all(recovery.map(sha256Hex))));
        await audit(env, "mfa_enabled", clientIp(request));
        return json({ ok: true, recovery_codes: recovery });
      }
      if (path === "/api/admin/logout" && request.method === "POST") {
        return json({ ok: true }, 200, { "set-cookie": "ff_admin=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0" });
      }
      if (path.startsWith("/api/admin/")) {
        if (!(await isAdmin(request, env))) return err("Not signed in.", 401);
        if (request.method !== "GET") {
          const origin = request.headers.get("origin");
          if (origin && new URL(origin).host !== url.host) return err("Cross-site request blocked.", 403);
          if (!origin && request.headers.get("sec-fetch-site") === "cross-site") return err("Cross-site request blocked.", 403);
        }
        if (path === "/api/admin/health") return json({ ok: true, sheets_configured: Boolean((env.APPS_SCRIPT_URL && env.APPS_SCRIPT_SECRET) || (env.GOOGLE_SERVICE_ACCOUNT_JSON && env.SHEET_ID)) });
        if (path === "/api/admin/export.csv" && request.method === "GET") {
          const rows = (await env.DB.prepare("SELECT * FROM jobs ORDER BY job_number").all()).results;
          const cols = ["job_number","created_at","status","customer_name","phone","email","town","equipment_type","brand","model","service_type","total_cents","paid","payment_method","sheet_invoice_number","sync_status"];
          const csvEsc = (v) => {
            const s = String(v ?? "");
            const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; // CSV formula injection guard
            return `"${safe.replace(/"/g, '""')}"`;
          };
          const csv = [cols.join(","), ...rows.map((r) => cols.map((c) => csvEsc(r[c])).join(","))].join("\n");
          await audit(env, "export_csv", `${rows.length} jobs`);
          return new Response(csv, { headers: { "content-type": "text/csv", "content-disposition": "attachment; filename=fix-and-fetch-jobs.csv", "cache-control": "no-store" } });
        }
        if (path === "/api/admin/audit" && request.method === "GET") {
          const rows = (await env.DB.prepare("SELECT * FROM audit_log ORDER BY id DESC LIMIT 100").all()).results;
          return json({ ok: true, entries: rows });
        }
        if (path === "/api/admin/jobs" && request.method === "GET") return handleAdminJobs(request, env, url);
        if (path === "/api/admin/jobs" && request.method === "POST") return handleAdminCreateJob(request, env);
        const m = path.match(/^\/api\/admin\/jobs\/([0-9a-f-]{36})$/);
        if (m && request.method === "PATCH") return handleAdminUpdateJob(request, env, m[1]);
        if (m && request.method === "GET") {
          const row = await env.DB.prepare("SELECT * FROM jobs WHERE id=?").bind(m[1]).first();
          return row ? json({ ok: true, job: publicJob(row) }) : err("Job not found.", 404);
        }
        return err("Not found.", 404);
      }
      if (path.startsWith("/api/")) return err("Not found.", 404);
      // Static assets (Cloudflare Workers static assets binding)
      if (env.ASSETS) return env.ASSETS.fetch(request);
      return new Response("Not found", { status: 404 });
    } catch (e) {
      const msg = String(e.message || "");
      if (["Request too large.", "Invalid request."].includes(msg)) return err(msg, 400);
      console.error(e);
      return err("Server error. Please try again or call.", 500);
    }
  },
};

// --- TOTP MFA (authenticator app), secret stored in D1 settings ---
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32Encode(bytes) {
  let bits = 0, val = 0, out = "";
  for (const b of bytes) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function base32Decode(s) {
  let bits = 0, val = 0; const out = [];
  for (const c of s.replace(/=+$/, "").toUpperCase()) { const i = B32.indexOf(c); if (i < 0) continue; val = (val << 5) | i; bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return new Uint8Array(out);
}
async function totpCode(secretB32, counter) {
  const key = await crypto.subtle.importKey("raw", base32Decode(secretB32), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const msg = new DataView(new ArrayBuffer(8)); msg.setBigUint64(0, BigInt(counter));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg.buffer));
  const off = sig[sig.length - 1] & 15;
  const bin = ((sig[off] & 127) << 24) | (sig[off + 1] << 16) | (sig[off + 2] << 8) | sig[off + 3];
  return String(bin % 1000000).padStart(6, "0");
}
async function verifyTotp(secretB32, code) {
  const clean = String(code || "").replace(/\D/g, "");
  if (clean.length !== 6) return false;
  const counter = Math.floor(Date.now() / 30000);
  for (const c of [counter - 1, counter, counter + 1]) {
    if (timingSafeEqual(await totpCode(secretB32, c), clean)) return true;
  }
  return false;
}
async function getSetting(env, key) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)").run();
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key=?").bind(key).first();
  return row ? row.value : null;
}
async function setSetting(env, key, value) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)").run();
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(key, value).run();
}
async function sha256Hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
