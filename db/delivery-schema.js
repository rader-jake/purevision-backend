// What happened to each text after we handed it to Twilio, plus the Today-page items staff have cleared.

export function ensureDeliverySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sms_deliveries (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      sid            TEXT UNIQUE,              -- Twilio message SID; null when Twilio refused the send outright
      shop_id        TEXT,
      lead_id        INTEGER,
      to_phone       TEXT NOT NULL,
      body           TEXT,
      status         TEXT NOT NULL,            -- queued | sent | delivered | undelivered | failed
      error_code     INTEGER,
      error_message  TEXT,
      created_at     TEXT NOT NULL,            -- UTC ISO
      updated_at     TEXT NOT NULL,
      receipt_at     TEXT                      -- when Twilio last told us about it
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_deliveries_created ON sms_deliveries (created_at)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_deliveries_phone ON sms_deliveries (to_phone, id)`);

  db.exec(`
    CREATE TABLE IF NOT EXISTS attention_dismissals (
      shop_id     TEXT NOT NULL,
      item_key    TEXT NOT NULL,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (shop_id, item_key)
    )
  `);
}
