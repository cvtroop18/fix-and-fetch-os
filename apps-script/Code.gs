// Vincent's Fix & Fetch — cashflow sheet sync webhook.
// Bound to Master Cashflow Spreadsheet 2027 only. Authenticated by shared secret
// stored in Script Properties (SYNC_SECRET). Idempotent via sync_id in Notes.
function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var body = JSON.parse(e.postData.contents);
    var secret = PropertiesService.getScriptProperties().getProperty("SYNC_SECRET");
    if (!secret || body.secret !== secret) return reply({ ok: false, error: "unauthorized" });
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
    if (!row) return reply({ ok: false, error: "Jobs sheet is full (300 rows). Extend formulas." });
    var v = body.values;
    sheet.getRange(row, 2, 1, 2).setValues([[v.B, v.C]]);       // B customer, C service
    sheet.getRange(row, 5, 1, 2).setValues([[v.E, v.F]]);       // E amount, F payment
    sheet.getRange(row, 9).setValue(v.I);                        // I who did it
    sheet.getRange(row, 11, 1, 2).setValues([[v.K, v.L]]);      // K notes, L referral fee
    SpreadsheetApp.flush();
    var invoice = sheet.getRange(row, 4).getValue();             // D invoice # (formula)
    return reply({ ok: true, row: row, invoice_number: invoice || row - 1 });
  } catch (err) {
    return reply({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}
function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
