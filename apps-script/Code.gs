// Vincent's Fix & Fetch — cashflow sheet sync + invoice doc webhook.
// Bound to Master Cashflow Spreadsheet 2027. Authenticated by shared secret
// in Script Properties (SYNC_SECRET). Idempotent via sync_id in Notes.
var TEMPLATE_ID = "19TSKlx63UMU6eqlLejfksXJDAcBrVGeN1fo1bEOI6H8"; // Small Engine Repair Invoices (Flyers)
var BUSINESS_FOLDER_ID = "1AtrLHmFSILAqluqAAcYlzLx0bZEHDqaH";

function doPost(e) {
  // Authenticate BEFORE locking: unauthenticated calls must not block sync.
  var body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return reply({ ok: false, error: "bad request" }); }
  var secret = PropertiesService.getScriptProperties().getProperty("SYNC_SECRET");
  if (!secret || !timingSafeEqual(String(body.secret || ""), secret)) return reply({ ok: false, error: "unauthorized" });
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    if (body.action === "invoice") return reply(createInvoiceDoc(body.job));
    if (body.action === "void") return reply(voidInvoice(body));
    if (body.action === "mileage") return reply(logMileage(body));
    return reply(syncRow(body));
  } catch (err) {
    return reply({ ok: false, error: "sync failed" });
  } finally {
    lock.releaseLock();
  }
}
function safeText(s) {
  s = String(s || "");
  return /^[=+\-@\t\r]/.test(s) ? "'" + s : s;
}

function syncRow(body) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Jobs");
  var values = sheet.getRange("B2:K301").getValues();
  var row = null;
  for (var i = 0; i < values.length; i++) {
    if (String(values[i][9] || "").indexOf("sync:" + body.sync_id) !== -1) { row = i + 2; break; }
  }
  if (!row) {
    for (var j = 0; j < 300; j++) {
      var r = values[j] || [];
      var occupied = [r[0], r[1], r[3], r[4], r[9]].some(function (c) { return String(c || "").trim() !== ""; });
      if (!occupied) { row = j + 2; break; }
    }
  }
  if (!row) return { ok: false, error: "Jobs sheet is full (300 rows). Extend formulas." };
  var v = body.values;
  // Plain-text format first: customer text must never evaluate as a formula.
  sheet.getRange(row, 2, 1, 11).setNumberFormat("@");
  sheet.getRange(row, 5).setNumberFormat("0.00");
  sheet.getRange(row, 12).setNumberFormat("0.00");
  var payment = ["Cash", "Check", "Unpaid"].indexOf(v.F) !== -1 ? v.F : "Unpaid";
  var who = v.I === "Ringo (referral)" ? v.I : "Carter";
  sheet.getRange(row, 2, 1, 2).setValues([[safeText(v.B), safeText(v.C)]]);
  sheet.getRange(row, 5, 1, 2).setValues([[Number(v.E) || 0, payment]]);
  sheet.getRange(row, 9).setValue(who);
  sheet.getRange(row, 11, 1, 2).setValues([[safeText(v.K), v.L === "" ? "" : Number(v.L) || 0]]);
  SpreadsheetApp.flush();
  var invoice = sheet.getRange(row, 4).getValue();
  return { ok: true, row: row, invoice_number: invoice || row - 1 };
}

function createInvoiceDoc(job) {
  var folder = getOrCreateFolder(BUSINESS_FOLDER_ID, "Invoices");
  var name = "Invoice #" + (job.invoice_number || job.job_number) + " — " + job.customer_name + " (Job #" + job.job_number + ")";
  var copy = DriveApp.getFileById(TEMPLATE_ID).makeCopy(name, folder);
  var doc = DocumentApp.openById(copy.getId());
  var body = doc.getBody();
  function fill(label, value) {
    if (value) body.replaceText(label + ":\\s*_+", label + ": " + value);
  }
  body.replaceText("Invoice Date\\s*_+", "Invoice Date " + job.date);
  fill("Name", job.customer_name);
  fill("Address", [job.address, job.town].filter(Boolean).join(", "));
  body.replaceText("Phone #:\\s*_+", "Phone #: " + (job.phone || ""));
  fill("Year/Brand", job.brand);
  body.replaceText("Model #:\\s*_+", "Model #: " + (job.model || ""));
  // replaceText hits Engine/Deck Model too; blank those back out.
  body.replaceText("Engine Model #:.*", "Engine Model #: ________________________________");
  body.replaceText("Deck Model #:.*", "Deck Model #: ________________________________");
  // Line items into the parts table (first table with a Part Name header)
  var tables = body.getTables();
  for (var t = 0; t < tables.length; t++) {
    var table = tables[t];
    if (table.getNumRows() > 1 && table.getCell(0, 0).getText().indexOf("Part Name") !== -1) {
      var items = (job.line_items || []).filter(function (i) { return !/labor|shop charge/i.test(i.description); });
      for (var k = 0; k < items.length && k + 1 < table.getNumRows(); k++) {
        var it = items[k];
        var cells = [it.description, job.work_done || "", String(it.qty),
          "$" + (it.unit_cents / 100).toFixed(2), "$" + (it.line_total_cents / 100).toFixed(2)];
        for (var c = 0; c < Math.min(cells.length, table.getRow(k + 1).getNumCells()); c++) {
          table.getCell(k + 1, c).setText(cells[c]);
        }
      }
      break;
    }
  }
  var total = "$" + (job.total_cents / 100).toFixed(2);
  body.replaceText("Grand Total:", "@@GRAND@@");
  body.replaceText("Total:", "Total: " + total);
  body.replaceText("@@GRAND@@", "Grand Total: " + total + (job.paid ? "  (PAID — " + job.payment_method + ")" : "  (cash or check)"));
  doc.saveAndClose();
  return { ok: true, url: copy.getUrl(), name: name };
}

function getOrCreateFolder(parentId, name) {
  var parent = DriveApp.getFolderById(parentId);
  var it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

function voidInvoice(body) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Jobs");
  var values = sheet.getRange("B2:K301").getValues();
  for (var i = 0; i < values.length; i++) {
    if (String(values[i][9] || "").indexOf("sync:" + body.sync_id) !== -1) {
      var row = i + 2;
      // Preserve invoice number/audit trail: mark VOID, zero amount, never reuse row.
      sheet.getRange(row, 5, 1, 2).setValues([[0, "Unpaid"]]);
      var notes = String(values[i][9] || "");
      sheet.getRange(row, 11).setValue("VOID " + new Date().toISOString().slice(0, 10) + " · " + notes);
      break;
    }
  }
  if (body.invoice_doc_url) {
    var m = String(body.invoice_doc_url).match(/\/d\/([a-zA-Z0-9_-]+)/);
    if (m) { try { DriveApp.getFileById(m[1]).setTrashed(true); } catch (e) {} }
  }
  SpreadsheetApp.flush();
  return { ok: true };
}
function logMileage(body) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Deductions");
  var values = sheet.getRange("B2:F301").getValues();
  var tag = "sync:" + body.sync_id;
  for (var i = 0; i < values.length; i++) {
    if (String(values[i][4] || "").indexOf(tag) !== -1) {
      sheet.getRange(i + 2, 5).setValue(Number(body.miles) || 0);
      sheet.getRange(i + 2, 6).setValue(safeText(body.reason) + " · " + tag);
      SpreadsheetApp.flush();
      return { ok: true, row: i + 2, updated: true };
    }
  }
  for (var j = 0; j < 300; j++) {
    var r = values[j] || [];
    if (!String(r[3] || "").trim() && !String(r[4] || "").trim()) {
      sheet.getRange(j + 2, 2).setValue("Mileage");
      sheet.getRange(j + 2, 5).setValue(Number(body.miles) || 0);
      sheet.getRange(j + 2, 6).setValue(safeText(body.reason) + " · " + tag);
      SpreadsheetApp.flush();
      return { ok: true, row: j + 2 };
    }
  }
  return { ok: false, error: "Deductions sheet is full (300 rows)." };
}
function timingSafeEqual(a, b) {
  var len = Math.max(a.length, b.length);
  var diff = a.length ^ b.length;
  for (var i = 0; i < len; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}
function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
