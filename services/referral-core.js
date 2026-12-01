// ─── REFERRAL ENGINE ─────────────────────────────────────────────────────────
// Takes the database as an argument so it can be tested against an in-memory DB and reused for
// other shops. It only reads `leads` (id, shop_id, lead_name, lead_phone, call_status,
// deposit_paid, created_at) and owns the referral_* tables (see db/referral-schema.js).
//
// Rules enforced here, never in the browser:
//  - the referrer must be an existing customer (only they have a code)
//  - no self-referrals
//  - the referred person must be a first-time customer
//  - a person can be referred once (database-enforced, so races can't double-redeem)
//  - a referral only counts once the service is completed and paid (markCompleted)

const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // no 0/O/1/I so codes survive being read aloud

/** Last 10 digits, or null if it isn't a usable US number. */
export function phoneKey(raw) {
  const d = String(raw ?? "").replace(/\D/g, "").slice(-10);
  return d.length === 10 ? d : null;
}

/** Accepts "pv8k42", "PV-8K 42", etc. */
export function normalizeCode(raw) {
  return String(raw ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
}

// SQL for the same last-10-digits key, applied to a stored lead_phone like "+1 (713) 408-6089".
const LEAD_PHONE_KEY = `substr(replace(replace(replace(replace(replace(l.lead_phone, '+', ''), '-', ''), ' ', ''), '(', ''), ')', ''), -10)`;

export class ReferralError extends Error {
  constructor(reason, message) {
    super(message || reason);
    this.reason = reason;
  }
}

export function createReferralService(db, { randomInt } = {}) {
  const rnd = randomInt ?? ((max) => Math.floor(Math.random() * max)); // tests can inject a deterministic one

  const logEvent = (referralId, shopId, type, detail) =>
    db.prepare(`INSERT INTO referral_events (referral_id, shop_id, type, detail) VALUES (?, ?, ?, ?)`)
      .run(referralId ?? null, shopId, type, detail ? JSON.stringify(detail) : null);

  // ── programs ───────────────────────────────────────────────────────────────
  function getProgram(shopId) {
    db.prepare(`INSERT OR IGNORE INTO referral_programs (shop_id, name) VALUES (?, 'default')`).run(shopId);
    return db.prepare(`SELECT * FROM referral_programs WHERE shop_id = ? AND name = 'default'`).get(shopId);
  }

  // ── who is a customer? ─────────────────────────────────────────────────────
  // A customer is someone with a paid deposit or a completed job, or someone imported from before
  // this system existed. Leads that belong to the person's own unresolved referral don't count
  // (otherwise paying their deposit would make them "not first-time" on their own booking).
  function isExistingCustomer(shopId, phone) {
    const key = phoneKey(phone);
    if (!key) return false;
    if (db.prepare(`SELECT 1 FROM known_customers WHERE shop_id = ? AND phone = ?`).get(shopId, key)) return true;
    const hit = db.prepare(`
      SELECT 1 FROM leads l
      WHERE l.shop_id = ? AND ${LEAD_PHONE_KEY} = ?
        AND (l.deposit_paid = 1 OR l.call_status = 'completed')
        AND l.id NOT IN (
          SELECT rl.lead_id FROM referral_leads rl JOIN referrals r ON r.id = rl.referral_id
          WHERE r.shop_id = ? AND r.referred_phone = ? AND r.status <> 'completed'
        )
      LIMIT 1
    `).get(shopId, key, shopId, key);
    return !!hit;
  }

  function customerName(shopId, key) {
    return db.prepare(`SELECT name FROM known_customers WHERE shop_id = ? AND phone = ?`).get(shopId, key)?.name
      ?? db.prepare(`
        SELECT l.lead_name AS name FROM leads l
        WHERE l.shop_id = ? AND ${LEAD_PHONE_KEY} = ? AND l.lead_name IS NOT NULL AND l.lead_name <> ''
        ORDER BY l.created_at DESC LIMIT 1
      `).get(shopId, key)?.name
      ?? null;
  }

  // ── codes ──────────────────────────────────────────────────────────────────
  function generateCode(prefix) {
    for (let len = 4; len <= 6; len++) {
      for (let attempt = 0; attempt < 12; attempt++) {
        let suffix = "";
        for (let i = 0; i < len; i++) suffix += CODE_ALPHABET[rnd(CODE_ALPHABET.length)];
        const code = prefix + suffix;
        if (!db.prepare(`SELECT 1 FROM referral_codes WHERE code = ?`).get(code)) return code;
      }
    }
    throw new Error("Could not generate a unique referral code");
  }

  function findCode(shopId, rawCode) {
    const code = normalizeCode(rawCode);
    if (!code) return null;
    return db.prepare(`SELECT * FROM referral_codes WHERE shop_id = ? AND code = ?`).get(shopId, code) ?? null;
  }

  /** The customer's permanent code, created on first call. Null if they aren't an existing customer. */
  function ensureCode(shopId, phone, name = null) {
    const key = phoneKey(phone);
    if (!key) return null;
    const existing = db.prepare(`SELECT * FROM referral_codes WHERE shop_id = ? AND phone = ?`).get(shopId, key);
    if (existing) return existing;
    if (!isExistingCustomer(shopId, key)) return null;
    const program = getProgram(shopId);
    const code = generateCode(program.code_prefix);
    // OR IGNORE: if two callers race, the UNIQUE(shop_id, phone) keeps exactly one row.
    db.prepare(`INSERT OR IGNORE INTO referral_codes (code, shop_id, phone, name) VALUES (?, ?, ?, ?)`)
      .run(code, shopId, key, name || customerName(shopId, key));
    return db.prepare(`SELECT * FROM referral_codes WHERE shop_id = ? AND phone = ?`).get(shopId, key);
  }

  /** Give every existing customer a code (safe to run repeatedly). */
  function backfillCodes(shopId) {
    const phones = new Set();
    for (const r of db.prepare(`SELECT phone FROM known_customers WHERE shop_id = ?`).all(shopId)) phones.add(r.phone);
    for (const r of db.prepare(`
      SELECT ${LEAD_PHONE_KEY} AS phone FROM leads l
      WHERE l.shop_id = ? AND (l.deposit_paid = 1 OR l.call_status = 'completed') AND l.lead_phone IS NOT NULL
    `).all(shopId)) if (phoneKey(r.phone)) phones.add(r.phone);
    let created = 0;
    for (const phone of phones) {
      const had = db.prepare(`SELECT 1 FROM referral_codes WHERE shop_id = ? AND phone = ?`).get(shopId, phone);
      if (!had && ensureCode(shopId, phone)) created++;
    }
    return { customers: phones.size, created };
  }

  function importKnownCustomers(shopId, rows) {
    const insert = db.prepare(`INSERT OR IGNORE INTO known_customers (shop_id, phone, name, source) VALUES (?, ?, ?, 'import')`);
    let added = 0, skipped = 0;
    db.transaction(() => {
      for (const row of rows) {
        const key = phoneKey(row.phone);
        if (!key) { skipped++; continue; }
        if (insert.run(shopId, key, row.name ? String(row.name).trim().slice(0, 120) : null).changes) added++;
        else skipped++;
      }
    })();
    return { added, skipped };
  }

  function listKnownCustomers(shopId) {
    return db.prepare(`
      SELECT k.phone, k.name, k.created_at, c.code,
        (SELECT COUNT(*) FROM referrals r
          WHERE r.shop_id = k.shop_id AND r.referrer_phone = k.phone AND r.status IN ('pending', 'completed')) AS referrals
      FROM known_customers k
      LEFT JOIN referral_codes c ON c.shop_id = k.shop_id AND c.phone = k.phone
      WHERE k.shop_id = ? ORDER BY k.id DESC LIMIT 500
    `).all(shopId);
  }

  /**
   * Undo a past-customer import (e.g. a referred friend was added there by mistake, which would
   * wrongly make them ineligible). Their code goes too, unless they've referred anyone or are
   * a customer for another reason.
   */
  function removeKnownCustomer(shopId, rawPhone) {
    const key = phoneKey(rawPhone);
    if (!key) return { removed: false, reason: "bad_phone" };
    return db.transaction(() => {
      if (!db.prepare(`DELETE FROM known_customers WHERE shop_id = ? AND phone = ?`).run(shopId, key).changes) {
        return { removed: false, reason: "not_found" };
      }
      const referredAnyone = db.prepare(`SELECT 1 FROM referrals WHERE shop_id = ? AND referrer_phone = ? LIMIT 1`).get(shopId, key);
      const codeRemoved = !referredAnyone && !isExistingCustomer(shopId, key)
        && db.prepare(`DELETE FROM referral_codes WHERE shop_id = ? AND phone = ?`).run(shopId, key).changes > 0;
      logEvent(null, shopId, "known_customer_removed", { phone: key, codeRemoved });
      return { removed: true, codeRemoved };
    })();
  }

  // ── eligibility ────────────────────────────────────────────────────────────
  /** Is this code real and the program on? Reveals nothing about the referrer. */
  function validateCode(shopId, rawCode) {
    const program = getProgram(shopId);
    const code = findCode(shopId, rawCode);
    if (!code || !program.active) return { ok: false, reason: "invalid_code" };
    return { ok: true, code: code.code, discountCents: program.discount_cents };
  }

  /** Full check for a specific person. Pure read — nothing is recorded. */
  function checkEligibility(shopId, rawCode, rawPhone) {
    const base = validateCode(shopId, rawCode);
    if (!base.ok) return base;
    const codeRow = findCode(shopId, rawCode);
    const phone = phoneKey(rawPhone);
    if (!phone) return { ok: false, reason: "bad_phone" };
    if (phone === codeRow.phone) return { ok: false, reason: "self_referral" };

    const active = db.prepare(`
      SELECT * FROM referrals WHERE shop_id = ? AND referred_phone = ? AND status IN ('pending', 'completed')
    `).get(shopId, phone);
    if (active) {
      // Re-checking the same referral (page refresh, rebooking) is fine; a different code is not.
      if (active.code === codeRow.code && active.status === "pending") {
        return { ok: true, code: codeRow.code, discountCents: active.discount_cents, existingReferralId: active.id };
      }
      return { ok: false, reason: "already_referred" };
    }
    if (isExistingCustomer(shopId, phone)) return { ok: false, reason: "not_first_time" };
    return { ok: true, code: codeRow.code, discountCents: base.discountCents };
  }

  // ── attach / lifecycle ─────────────────────────────────────────────────────
  /**
   * Record that this person is booking through a referral. Re-validates everything, is safe to
   * call repeatedly, and throws ReferralError if they don't qualify.
   */
  function attach({ shopId, code: rawCode, phone: rawPhone, leadId = null, source = "link" }) {
    return db.transaction(() => {
      const check = checkEligibility(shopId, rawCode, rawPhone);
      if (!check.ok) throw new ReferralError(check.reason);
      const phone = phoneKey(rawPhone);
      const codeRow = findCode(shopId, rawCode);
      const program = getProgram(shopId);

      let referralId = check.existingReferralId;
      if (!referralId) {
        referralId = db.prepare(`
          INSERT INTO referrals (program_id, shop_id, code, referrer_phone, referred_phone, referred_lead_id, source, discount_cents)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(program.id, shopId, codeRow.code, codeRow.phone, phone, leadId, source, check.discountCents).lastInsertRowid;
        logEvent(referralId, shopId, "created", { source, leadId, code: codeRow.code });
      } else if (leadId) {
        db.prepare(`UPDATE referrals SET referred_lead_id = ?, updated_at = datetime('now') WHERE id = ?`).run(leadId, referralId);
      }
      if (leadId) db.prepare(`INSERT OR IGNORE INTO referral_leads (referral_id, lead_id) VALUES (?, ?)`).run(referralId, leadId);
      return db.prepare(`SELECT * FROM referrals WHERE id = ?`).get(referralId);
    })();
  }

  function activeReferralFor(shopId, { leadId, phone }) {
    const key = phoneKey(phone);
    if (key) {
      const byPhone = db.prepare(`SELECT * FROM referrals WHERE shop_id = ? AND referred_phone = ? AND status IN ('pending', 'completed')`).get(shopId, key);
      if (byPhone) return byPhone;
    }
    if (leadId) {
      return db.prepare(`
        SELECT r.* FROM referrals r JOIN referral_leads rl ON rl.referral_id = r.id
        WHERE r.shop_id = ? AND rl.lead_id = ? AND r.status IN ('pending', 'completed') LIMIT 1
      `).get(shopId, leadId) ?? null;
    }
    return null;
  }

  /** The service was done and paid. Idempotent: a second call changes nothing. */
  function markCompleted({ shopId, leadId = null, phone = null, revenueCents }) {
    if (!Number.isInteger(revenueCents) || revenueCents <= 0) throw new ReferralError("bad_amount");
    return db.transaction(() => {
      const ref = activeReferralFor(shopId, { leadId, phone });
      if (!ref) return { changed: false, reason: "no_referral" };
      if (ref.status === "completed") return { changed: false, reason: "already_completed", referral: ref };
      db.prepare(`
        UPDATE referrals SET status = 'completed', revenue_cents = ?, completed_at = datetime('now'), updated_at = datetime('now')
        WHERE id = ? AND status = 'pending'
      `).run(revenueCents, ref.id);
      logEvent(ref.id, shopId, "completed", { revenueCents, leadId });
      return { changed: true, referral: db.prepare(`SELECT * FROM referrals WHERE id = ?`).get(ref.id) };
    })();
  }

  /** Cancelled, refunded, or otherwise not happening. Frees the person to be referred again. */
  function voidReferral({ shopId, leadId = null, phone = null, reason }) {
    return db.transaction(() => {
      const ref = activeReferralFor(shopId, { leadId, phone });
      if (!ref) return { changed: false, reason: "no_referral" };
      db.prepare(`UPDATE referrals SET status = 'void', void_reason = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(String(reason || "void").slice(0, 80), ref.id);
      logEvent(ref.id, shopId, "void", { reason, wasStatus: ref.status });
      return { changed: true, referral: db.prepare(`SELECT * FROM referrals WHERE id = ?`).get(ref.id) };
    })();
  }

  // ── reporting ──────────────────────────────────────────────────────────────
  function summary(shopId) {
    const row = db.prepare(`
      SELECT
        COUNT(*) FILTER (WHERE status IN ('pending', 'completed'))                            AS total,
        COUNT(*) FILTER (WHERE status = 'pending')                                            AS pending,
        COUNT(*) FILTER (WHERE status = 'completed')                                          AS completed,
        COUNT(*) FILTER (WHERE status = 'void')                                               AS void,
        COALESCE(SUM(revenue_cents) FILTER (WHERE status = 'completed'), 0)                   AS revenue_cents,
        COALESCE(SUM(discount_cents) FILTER (WHERE status = 'completed'), 0)                  AS discount_redeemed_cents,
        COALESCE(SUM(discount_cents) FILTER (WHERE status = 'pending'), 0)                    AS discount_pending_cents
      FROM referrals WHERE shop_id = ?
    `).get(shopId);
    return row;
  }

  function topReferrers(shopId, limit = 10) {
    return db.prepare(`
      SELECT referrer_phone AS phone,
             COUNT(*) FILTER (WHERE status IN ('pending', 'completed')) AS referrals,
             COUNT(*) FILTER (WHERE status = 'completed')               AS completed,
             COALESCE(SUM(revenue_cents) FILTER (WHERE status = 'completed'), 0) AS revenue_cents
      FROM referrals WHERE shop_id = ?
      GROUP BY referrer_phone
      HAVING referrals > 0
      ORDER BY completed DESC, referrals DESC, revenue_cents DESC
      LIMIT ?
    `).all(shopId, limit).map((r) => ({ ...r, name: customerName(shopId, r.phone) }));
  }

  function listReferrals(shopId, { status = null, referrerPhone = null, limit = 200 } = {}) {
    const where = [`shop_id = ?`];
    const args = [shopId];
    if (status) { where.push(`status = ?`); args.push(status); }
    const rp = phoneKey(referrerPhone);
    if (rp) { where.push(`referrer_phone = ?`); args.push(rp); }
    return db.prepare(`SELECT * FROM referrals WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`)
      .all(...args, Math.min(Math.max(limit, 1), 500))
      .map((r) => ({
        ...r,
        referrer_name: customerName(shopId, r.referrer_phone),
        referred_name: customerName(shopId, r.referred_phone),
      }));
  }

  return {
    getProgram, isExistingCustomer, ensureCode, findCode, backfillCodes, importKnownCustomers,
    listKnownCustomers, removeKnownCustomer,
    validateCode, checkEligibility, attach, markCompleted, voidReferral,
    summary, topReferrers, listReferrals, activeReferralFor, customerName,
  };
}
