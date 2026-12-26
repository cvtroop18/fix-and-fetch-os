-- Vincent's Fix & Fetch OS — D1 schema
CREATE TABLE IF NOT EXISTS counters (
  name TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);
INSERT OR IGNORE INTO counters (name, value) VALUES ('job_number', 100);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  job_number INTEGER NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',
  source TEXT NOT NULL DEFAULT 'web',
  customer_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT,
  town TEXT,
  equipment_type TEXT NOT NULL,
  brand TEXT,
  model TEXT,
  symptom TEXT,
  classification TEXT,
  diagnostic_json TEXT,
  service_type TEXT NOT NULL DEFAULT 'Small Engine Repair',
  dropoff_pickup TEXT NOT NULL DEFAULT 'dropoff',
  address TEXT,
  preferred_window TEXT,
  urgency TEXT,
  referred_by TEXT,
  customer_notes TEXT,
  internal_notes TEXT,
  diagnosis TEXT,
  work_done TEXT,
  line_items_json TEXT NOT NULL DEFAULT '[]',
  total_cents INTEGER NOT NULL DEFAULT 0,
  invoice_issued_at TEXT,
  paid INTEGER NOT NULL DEFAULT 0,
  payment_method TEXT,
  paid_at TEXT,
  amount_paid_cents INTEGER,
  who_did_it TEXT NOT NULL DEFAULT 'Carter',
  referral_fee_cents INTEGER,
  sheet_row INTEGER,
  sheet_invoice_number INTEGER,
  sync_id TEXT NOT NULL UNIQUE,
  sync_status TEXT NOT NULL DEFAULT 'pending',
  sync_error TEXT,
  synced_at TEXT,
  sync_hold INTEGER NOT NULL DEFAULT 0,
  invoice_doc_url TEXT
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  event TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_jobs_phone ON jobs(phone);
CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_sheet_row ON jobs(sheet_row) WHERE sheet_row IS NOT NULL;

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start TEXT NOT NULL
);
