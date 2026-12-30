// Ad tracking for website bookings. Square has no per-checkout metadata we rely on, so everything the
// payment webhook needs is stored here against the Square order id.
export function ensureMetaSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta_checkouts (
      order_id         TEXT PRIMARY KEY,
      booking_id       TEXT NOT NULL,
      lead_id          INTEGER,
      track            INTEGER NOT NULL DEFAULT 1, -- 0: never reported to Meta (referral bookings)
      value            REAL NOT NULL,
      service          TEXT,
      name             TEXT,
      phone            TEXT,
      email            TEXT,
      fbp              TEXT,
      fbc              TEXT,
      client_ip        TEXT,
      user_agent       TEXT,
      source_url       TEXT,
      landing_url      TEXT,
      utm_source       TEXT,
      utm_campaign     TEXT,
      utm_content      TEXT,
      created_at       TEXT DEFAULT (datetime('now')),
      paid_at          TEXT,
      purchase_sent_at TEXT
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS meta_checkouts_booking ON meta_checkouts(booking_id)`);

  for (const col of ["lead_email", "utm_source", "utm_campaign", "utm_content", "landing_url"]) {
    try { db.exec(`ALTER TABLE leads ADD COLUMN ${col} TEXT`); } catch { /* already exists */ }
  }

  // Which Square order a lead's "deposit paid" belongs to, so a returning customer's next deposit
  // is not mistaken for a repeat of the last one. Backfilled only when the column is first added.
  try {
    db.exec(`ALTER TABLE leads ADD COLUMN paid_order_id TEXT`);
    db.exec(`UPDATE leads SET paid_order_id = square_order_id WHERE deposit_paid = 1`);
  } catch { /* already exists */ }
}
