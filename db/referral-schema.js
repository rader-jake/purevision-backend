// ─── REFERRAL TABLES ─────────────────────────────────────────────────────────
// Additive and idempotent (CREATE ... IF NOT EXISTS), safe to run on every boot.
// People are identified by the last 10 digits of their phone number, never by lead id —
// one person can have several leads, and a referral has to follow the person.
//
// Reward amounts live on referral_programs, not in code, so a different discount (or, later,
// store credit / giveaway entries / milestones as extra reward rows pointing at a referral)
// is a data change rather than a refactor.
export function ensureReferralSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS referral_programs (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      shop_id        TEXT NOT NULL,
      name           TEXT NOT NULL DEFAULT 'default',
      code_prefix    TEXT NOT NULL DEFAULT 'PV',
      discount_cents INTEGER NOT NULL DEFAULT 2000 CHECK (discount_cents >= 0),
      active         INTEGER NOT NULL DEFAULT 1,
      created_at     TEXT DEFAULT (datetime('now')),
      UNIQUE (shop_id, name)
    );

    -- One permanent code per customer (per shop).
    CREATE TABLE IF NOT EXISTS referral_codes (
      code        TEXT PRIMARY KEY,
      shop_id     TEXT NOT NULL,
      phone       TEXT NOT NULL,
      name        TEXT,
      created_at  TEXT DEFAULT (datetime('now')),
      UNIQUE (shop_id, phone)
    );

    -- People who were customers before this system existed (one-time import).
    CREATE TABLE IF NOT EXISTS known_customers (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      shop_id     TEXT NOT NULL,
      phone       TEXT NOT NULL,
      name        TEXT,
      source      TEXT DEFAULT 'import',
      created_at  TEXT DEFAULT (datetime('now')),
      UNIQUE (shop_id, phone)
    );

    CREATE TABLE IF NOT EXISTS referrals (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      program_id       INTEGER NOT NULL,
      shop_id          TEXT NOT NULL,
      code             TEXT NOT NULL,
      referrer_phone   TEXT NOT NULL,
      referred_phone   TEXT NOT NULL,
      referred_lead_id INTEGER,
      status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'void')),
      source           TEXT NOT NULL DEFAULT 'link' CHECK (source IN ('link', 'code', 'admin')),
      discount_cents   INTEGER NOT NULL CHECK (discount_cents >= 0),
      revenue_cents    INTEGER,
      completed_at     TEXT,
      void_reason      TEXT,
      created_at       TEXT DEFAULT (datetime('now')),
      updated_at       TEXT DEFAULT (datetime('now')),
      CHECK (referrer_phone <> referred_phone)
    );
    -- A person can only be referred once at a time: this is what stops duplicate redemptions
    -- even if two requests race. A voided referral frees the person to be referred again.
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_referral_active_person
      ON referrals (shop_id, referred_phone) WHERE status IN ('pending', 'completed');
    CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals (shop_id, referrer_phone);
    CREATE INDEX IF NOT EXISTS idx_referrals_lead ON referrals (referred_lead_id);

    -- Every lead a referred person has booked under. Their own deposits must not make them
    -- look like a returning customer while their referral is still unresolved.
    CREATE TABLE IF NOT EXISTS referral_leads (
      referral_id INTEGER NOT NULL,
      lead_id     INTEGER NOT NULL,
      PRIMARY KEY (referral_id, lead_id)
    );

    -- Append-only audit trail (never updated or deleted).
    CREATE TABLE IF NOT EXISTS referral_events (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      referral_id  INTEGER,
      shop_id      TEXT NOT NULL,
      type         TEXT NOT NULL,
      detail       TEXT,
      created_at   TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_referral_events_referral ON referral_events (referral_id);
  `);
}
