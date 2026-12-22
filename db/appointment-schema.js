// Appointments are the source of truth for the schedule. Google Calendar is a mirror (gcal_* columns)
// so Jordy still sees everything on his phone, but nothing depends on Google being reachable.

import { ensureDeliverySchema } from "./delivery-schema.js";

export function ensureAppointmentSchema(db) {
  ensureDeliverySchema(db); // the text timeline joins each appointment text to its delivery result
  db.exec(`
    CREATE TABLE IF NOT EXISTS appointments (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      shop_id        TEXT NOT NULL,
      kind           TEXT NOT NULL DEFAULT 'appointment',       -- appointment | block
      lead_id        INTEGER,
      customer_name  TEXT,
      customer_phone TEXT,
      vehicle        TEXT,
      service        TEXT,
      price          TEXT,
      notes          TEXT,
      date           TEXT NOT NULL,                              -- YYYY-MM-DD, shop-local
      start_time     TEXT NOT NULL,                              -- HH:MM, shop-local (may be off-slot, e.g. 10:30)
      slot_hour      INTEGER NOT NULL,                           -- which slot it counts against (10:30 → the 10 AM slot)
      duration_min   INTEGER NOT NULL DEFAULT 90,
      starts_at      TEXT NOT NULL,                              -- UTC ISO
      status         TEXT NOT NULL DEFAULT 'scheduled',          -- scheduled | confirmed | completed | no_show | cancelled
      source         TEXT,                                       -- ai | booking_page | dashboard | import | ...
      gcal_event_id  TEXT,
      gcal_dirty     INTEGER NOT NULL DEFAULT 0,                 -- 1 = the calendar copy needs (re)syncing
      gcal_error     TEXT,
      created_at     TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
      confirmed_at   TEXT,
      completed_at   TEXT,
      cancelled_at   TEXT
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_appt_shop_date ON appointments (shop_id, date)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_appt_lead ON appointments (lead_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_appt_gcal ON appointments (gcal_event_id)`);

  // Everything we text about an appointment: confirmations, change notices and reminders.
  db.exec(`
    CREATE TABLE IF NOT EXISTS appointment_reminders (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      appointment_id INTEGER NOT NULL,
      shop_id        TEXT NOT NULL,
      lead_id        INTEGER,
      kind           TEXT NOT NULL,        -- confirmation | reschedule | cancel | 7d | 3d | 24h | 2h
      send_at        TEXT NOT NULL,        -- UTC ISO
      status         TEXT NOT NULL DEFAULT 'pending',   -- pending | sending | sent | skipped | failed | cancelled
      attempts       INTEGER NOT NULL DEFAULT 0,
      body           TEXT,
      sms_message_id INTEGER,
      note           TEXT,                 -- why it was skipped / failed
      claimed_at     TEXT,
      sent_at        TEXT,
      created_at     TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  try { db.exec(`ALTER TABLE appointment_reminders ADD COLUMN sms_sid TEXT`); } catch { /* already exists */ }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_reminders_due ON appointment_reminders (status, send_at)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_reminders_appt ON appointment_reminders (appointment_id)`);

  // Append-only history of what happened to each appointment.
  db.exec(`
    CREATE TABLE IF NOT EXISTS appointment_events (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      appointment_id INTEGER NOT NULL,
      shop_id        TEXT NOT NULL,
      type           TEXT NOT NULL,        -- created | rescheduled | updated | confirmed | cancelled | completed | no_show | reopened | imported
      detail         TEXT,                 -- JSON
      created_at     TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_appt_events_appt ON appointment_events (appointment_id)`);
}
