import { db } from "./connection.js";
import { ensureReferralSchema } from "./referral-schema.js";
import { ensureAppointmentSchema } from "./appointment-schema.js";
import { ensureDeliverySchema } from "./delivery-schema.js";
import { ensureMetaSchema } from "./meta-schema.js";

// ─── DATABASE SETUP ───────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS leads (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    shop_id         TEXT NOT NULL,
    lead_name       TEXT,
    lead_phone      TEXT,
    lead_vehicle    TEXT,
    lead_special    TEXT,
    call_status     TEXT DEFAULT 'pending',
    call_id         TEXT,
    call_attempts   INTEGER DEFAULT 0,
    booked_at       TEXT,
    square_order_id TEXT,
    deposit_sent    INTEGER DEFAULT 0,
    deposit_paid    INTEGER DEFAULT 0,
    created_at      TEXT DEFAULT (datetime('now'))
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS sms_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id INTEGER,
    direction TEXT,
    body TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);

// Append-only proof of opt-in: one row per website submission, with the exact wording that was shown.
db.exec(`
  CREATE TABLE IF NOT EXISTS consent_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id INTEGER,
    phone TEXT,
    source TEXT,
    demo_consent INTEGER,
    marketing_consent INTEGER,
    version TEXT,
    consent_text TEXT,
    ip TEXT,
    user_agent TEXT,
    page_url TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);

// Photos sent from the dashboard. Twilio fetches them from GET /media/:id; the id is the only secret.
db.exec(`
  CREATE TABLE IF NOT EXISTS media (
    id TEXT PRIMARY KEY,
    mime TEXT NOT NULL,
    data BLOB NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS outreach_leads (
    id TEXT PRIMARY KEY,
    name TEXT,
    biz TEXT,
    phone TEXT,
    vertical TEXT,
    city TEXT,
    notes TEXT,
    status TEXT DEFAULT 'new',
    touch INTEGER DEFAULT 1,
    added TEXT
  )
`);

db.prepare(`CREATE TABLE IF NOT EXISTS call_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lead_id INTEGER,
  shop_id TEXT,
  lead_name TEXT,
  lead_phone TEXT,
  outcome TEXT,
  notes TEXT DEFAULT '',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`).run();

// Voice calls (click-to-call, inbound with missed-call text-back, power dialer).
// direction: inbound | outbound. `phone` is the other party. Calls are not recorded; only voicemails are kept.
db.exec(`
  CREATE TABLE IF NOT EXISTS voice_calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    call_sid TEXT,
    direction TEXT,
    shop_id TEXT,
    lead_id INTEGER,
    phone TEXT,
    status TEXT,
    duration INTEGER,
    textback_sent INTEGER DEFAULT 0,
    voicemail_url TEXT,
    voicemail_seconds INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);

// ─── FIRE LEADS (Integrity Claims) ────────────────────────────────────────────
// One lead can carry up to ~14 phone numbers; we try them one at a time.
// status: untried | sent | replied | wrong_number | no_response
db.exec(`
  CREATE TABLE IF NOT EXISTS lead_phones (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id    INTEGER NOT NULL,
    phone      TEXT NOT NULL,
    status     TEXT DEFAULT 'untried',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_lead_phones_lead ON lead_phones (lead_id)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_lead_phones_phone ON lead_phones (phone)`);

// Spreadsheet fields that don't fit the generic leads columns.
db.exec(`
  CREATE TABLE IF NOT EXISTS fire_leads (
    lead_id        INTEGER PRIMARY KEY,
    incident       TEXT,
    incident_date  TEXT,
    property_type  TEXT,
    address        TEXT,
    city           TEXT,
    county         TEXT,
    email          TEXT,
    notes          TEXT,
    created_at     DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_fire_leads_incident ON fire_leads (incident)`);

// ─── LEAD NOTES TABLE ─────────────────────────────────────────────────────────
// Internal staff notes. Attached to a lead and/or a Google Calendar event id;
// `source` records where it was written ('appointment' | 'call').
db.exec(`
  CREATE TABLE IF NOT EXISTS lead_notes (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    shop_id    TEXT NOT NULL,
    lead_id    INTEGER,
    event_id   TEXT,
    body       TEXT NOT NULL,
    author     TEXT,
    source     TEXT DEFAULT 'appointment',
    created_at TEXT DEFAULT (datetime('now'))
  )
`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_lead_notes_lead ON lead_notes (lead_id)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_lead_notes_event ON lead_notes (event_id)`);

// ─── SCHEDULED JOBS TABLE ─────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS scheduled_jobs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id     INTEGER NOT NULL,
    shop_id     TEXT NOT NULL,
    job_type    TEXT NOT NULL,
    attempt     INTEGER DEFAULT 1,
    send_at     TEXT NOT NULL,
    status      TEXT DEFAULT 'pending',
    created_at  TEXT DEFAULT (datetime('now'))
  )
`);

try {
  db.exec(`ALTER TABLE leads ADD COLUMN call_attempts INTEGER DEFAULT 0`);
} catch(e) { /* already exists */ }
try {
  db.exec(`ALTER TABLE leads ADD COLUMN manual_mode INTEGER DEFAULT 0`);
} catch(e) { /* already exists */ }
try {
  db.exec(`ALTER TABLE leads ADD COLUMN form_id TEXT`);
} catch(e) { /* already exists */ }
try {
  db.exec(`ALTER TABLE scheduled_jobs ADD COLUMN custom_message TEXT`);
} catch(e) { /* already exists */ }
try {
  db.exec(`ALTER TABLE leads ADD COLUMN pending_appointment_time TEXT`);
} catch(e) { /* already exists */ }
for (const col of ["meta_fbp", "meta_fbc", "meta_user_agent", "meta_ip", "meta_source_url"]) {
  try {
    db.exec(`ALTER TABLE leads ADD COLUMN ${col} TEXT`);
  } catch(e) { /* already exists */ }
}
try {
  db.exec(`ALTER TABLE leads ADD COLUMN quote_total INTEGER`);
} catch(e) { /* already exists */ }
// ShopDesk's own demo leads: which opt-in boxes they ticked (1 = the live AI demo texts, 2 = marketing texts) and when.
for (const col of ["demo_consent INTEGER DEFAULT 0", "demo_consent_at TEXT", "marketing_consent INTEGER DEFAULT 0", "marketing_consent_at TEXT"]) {
  try {
    db.exec(`ALTER TABLE leads ADD COLUMN ${col}`);
  } catch(e) { /* already exists */ }
}
for (const col of ["sms_consent INTEGER DEFAULT 0", "sms_consent_at TEXT", "sms_consent_url TEXT"]) {
  try {
    db.exec(`ALTER TABLE leads ADD COLUMN ${col}`);
  } catch(e) { /* already exists */ }
}

// ─── REFERRALS ────────────────────────────────────────────────────────────────
ensureReferralSchema(db);

// ─── APPOINTMENTS ─────────────────────────────────────────────────────────────
ensureAppointmentSchema(db);

// ─── TEXT DELIVERY TRACKING ───────────────────────────────────────────────────
ensureDeliverySchema(db);

// ─── AD TRACKING ──────────────────────────────────────────────────────────────
ensureMetaSchema(db);

// When the service was finished and what the customer paid in total (deposit included, after discounts).
for (const col of ["completed_at TEXT", "final_paid_cents INTEGER"]) {
  try {
    db.exec(`ALTER TABLE leads ADD COLUMN ${col}`);
  } catch(e) { /* already exists */ }
}
