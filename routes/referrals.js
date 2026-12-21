import express from "express";
import crypto from "node:crypto";
import { db } from "../db/connection.js";
import { cancelAllJobsForLead } from "../workers/follow-ups.js";
import { referrals, ReferralError, REFERRAL_SHOP as SHOP, referralLink } from "../services/referrals.js";
import { phoneKey } from "../services/referral-core.js";
import { appointments } from "../services/appointments.js";

const router = express.Router();

function secretOk(given) {
  const want = process.env.MANUAL_ENTRY_SECRET;
  if (!want || typeof given !== "string") return false;
  const a = Buffer.from(given), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const staffOnly = (req, res, next) =>
  secretOk(req.body?.secret) ? next() : res.status(403).json({ error: "Unauthorized" });

// ─── PUBLIC: CHECK A CODE (booking page) ─────────────────────────────────────
// Deliberately tells the caller almost nothing: never who the referrer is, and never whether a
// phone number belongs to an existing customer. Rate limited so codes can't be guessed in bulk.
const hits = new Map();
function rateLimited(ip, max = 30, windowMs = 10 * 60 * 1000) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < windowMs);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
  return recent.length > max;
}

router.post("/referral/validate", (req, res) => {
  const ip = (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket?.remoteAddress || "unknown";
  if (rateLimited(ip)) return res.status(429).json({ valid: false, reason: "rate_limited" });
  try {
    const { code, phone } = req.body || {};
    const r = phone ? referrals.checkEligibility(SHOP, code, phone) : referrals.validateCode(SHOP, code);
    if (r.ok) return res.json({ valid: true, discount_cents: r.discountCents });
    const reason = r.reason === "invalid_code" || r.reason === "bad_phone" ? r.reason : "not_eligible";
    return res.json({ valid: false, reason });
  } catch (e) {
    console.error("[Referral] validate failed:", e.message);
    return res.json({ valid: false, reason: "error" });
  }
});

// ─── STAFF: OVERVIEW ─────────────────────────────────────────────────────────
router.post("/admin/referrals/overview", staffOnly, (req, res) => {
  const status = ["pending", "completed", "void"].includes(req.body.status) ? req.body.status : null;
  res.json({
    success: true,
    summary: referrals.summary(SHOP),
    top_referrers: referrals.topReferrers(SHOP, 10),
    referrals: referrals.listReferrals(SHOP, { status, limit: 200 }),
  });
});

// ─── STAFF: ONE CUSTOMER (code, link, history) ───────────────────────────────
router.post("/admin/referrals/customer", staffOnly, (req, res) => {
  const key = phoneKey(req.body.phone);
  if (!key) return res.status(400).json({ error: "Valid phone required" });
  const code = referrals.ensureCode(SHOP, key);
  res.json({
    success: true,
    phone: key,
    name: referrals.customerName(SHOP, key),
    is_customer: referrals.isExistingCustomer(SHOP, key),
    code: code?.code ?? null,
    link: code ? referralLink(code.code) : null,
    made: referrals.listReferrals(SHOP, { referrerPhone: key }),
    referred_by: db.prepare(`SELECT * FROM referrals WHERE shop_id = ? AND referred_phone = ? ORDER BY id DESC LIMIT 1`).get(SHOP, key) ?? null,
  });
});

// ─── STAFF: FIND A CUSTOMER BY NAME OR PHONE ─────────────────────────────────
router.post("/admin/referrals/search", staffOnly, (req, res) => {
  const term = String(req.body.q || "").trim().slice(0, 60);
  if (term.length < 2) return res.json({ customers: [] });
  const like = `%${term.replace(/[\\%_]/g, "\\$&")}%`;
  const digits = term.replace(/\D/g, "");
  const phoneLike = digits.length >= 3 ? `%${digits}%` : like;
  const phoneCol = `replace(replace(replace(replace(replace(lead_phone, '+', ''), '-', ''), ' ', ''), '(', ''), ')', '')`;
  const rows = db.prepare(`
    SELECT lead_name AS name, lead_phone AS phone, MAX(created_at) AS last_seen FROM leads
    WHERE shop_id = ? AND lead_phone IS NOT NULL AND (deposit_paid = 1 OR call_status = 'completed')
      AND (lead_name LIKE ? ESCAPE '\\' OR ${phoneCol} LIKE ? ESCAPE '\\')
    GROUP BY ${phoneCol} ORDER BY last_seen DESC LIMIT 10
  `).all(SHOP, like, phoneLike);
  const known = db.prepare(`
    SELECT name, phone, created_at AS last_seen FROM known_customers
    WHERE shop_id = ? AND (name LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\') LIMIT 10
  `).all(SHOP, like, phoneLike);
  const seen = new Set();
  const customers = [...rows, ...known].filter((r) => {
    const k = phoneKey(r.phone);
    if (!k || seen.has(k)) return false;
    seen.add(k);
    r.phone = k;
    return true;
  });
  res.json({ customers: customers.slice(0, 10) });
});

// ─── STAFF: ATTRIBUTE A BOOKING TO A REFERRER MANUALLY ───────────────────────
// The friend is either an existing lead (lead_id) or someone not in the system yet
// (friend: { name, phone }) — in which case a lead is created for them. No text is sent.
router.post("/admin/referrals/attribute", staffOnly, (req, res) => {
  const { referrer_phone, lead_id, friend } = req.body;
  try {
    const code = referrals.ensureCode(SHOP, referrer_phone);
    if (!code) return res.status(400).json({ error: "That person isn't an existing customer, so they have no referral code." });

    let lead = null;
    let friendPhone = null;
    if (lead_id) {
      lead = db.prepare(`SELECT * FROM leads WHERE id = ? AND shop_id = ?`).get(Number(lead_id), SHOP);
      if (!lead) return res.status(404).json({ error: "Lead not found" });
      friendPhone = lead.lead_phone;
    } else if (friend) {
      friendPhone = phoneKey(friend.phone);
      const name = String(friend.name || "").trim().slice(0, 120);
      if (!friendPhone || !name) return res.status(400).json({ error: "Enter the friend's name and a 10-digit phone number." });
      lead = db.prepare(`
        SELECT * FROM leads WHERE shop_id = ?
          AND substr(replace(replace(replace(replace(replace(lead_phone, '+', ''), '-', ''), ' ', ''), '(', ''), ')', ''), -10) = ?
        ORDER BY created_at DESC LIMIT 1
      `).get(SHOP, friendPhone) ?? null;
      friend.name = name;
    } else {
      return res.status(400).json({ error: "Choose a lead or enter the friend's details." });
    }

    // Check first so a rejected friend never leaves a stray lead behind.
    const check = referrals.checkEligibility(SHOP, code.code, friendPhone);
    if (!check.ok) throw new ReferralError(check.reason);

    const referral = db.transaction(() => {
      if (!lead) {
        const id = db.prepare(`INSERT INTO leads (shop_id, lead_name, lead_phone, call_status) VALUES (?, ?, ?, 'pending')`)
          .run(SHOP, friend.name, `+1${friendPhone}`).lastInsertRowid;
        lead = db.prepare(`SELECT * FROM leads WHERE id = ?`).get(id);
      }
      return referrals.attach({ shopId: SHOP, code: code.code, phone: friendPhone, leadId: lead.id, source: "admin" });
    })();
    res.json({ success: true, referral, lead_id: lead.id });
  } catch (e) {
    if (e instanceof ReferralError) return res.status(409).json({ error: friendly(e.reason), reason: e.reason });
    console.error("[Referral] attribute failed:", e.message);
    res.status(500).json({ error: "Could not attribute referral" });
  }
});

// ─── STAFF: VOID ─────────────────────────────────────────────────────────────
router.post("/admin/referrals/void", staffOnly, (req, res) => {
  const r = referrals.voidReferral({ shopId: SHOP, leadId: Number(req.body.lead_id) || null, phone: req.body.phone, reason: req.body.reason || "voided by staff" });
  res.json({ success: true, ...r });
});

// ─── STAFF: ONE-TIME SETUP ───────────────────────────────────────────────────
router.post("/admin/referrals/backfill", staffOnly, (_req, res) => res.json({ success: true, ...referrals.backfillCodes(SHOP) }));

router.post("/admin/referrals/past-customers", staffOnly, (_req, res) => {
  res.json({
    success: true,
    customers: referrals.listKnownCustomers(SHOP).map((c) => ({ ...c, link: c.code ? referralLink(c.code) : null })),
  });
});

router.post("/admin/referrals/remove-past-customer", staffOnly, (req, res) => {
  const r = referrals.removeKnownCustomer(SHOP, req.body.phone);
  if (!r.removed) return res.status(404).json({ error: "That past customer wasn't found." });
  res.json({ success: true, ...r });
});

router.post("/admin/referrals/import-customers", staffOnly, (req, res) => {
  const rows = Array.isArray(req.body.customers) ? req.body.customers.slice(0, 5000) : [];
  const result = referrals.importKnownCustomers(SHOP, rows);
  res.json({ success: true, ...result, ...referrals.backfillCodes(SHOP) });
});

// ─── STAFF: SERVICE COMPLETED + PAID ─────────────────────────────────────────
// Marks the lead completed with what the customer paid in total (deposit included, after any
// discount). This is the only thing that turns a referral into a successful one.
router.post("/admin/complete-appointment", staffOnly, (req, res) => {
  const lead = db.prepare(`SELECT * FROM leads WHERE id = ? AND shop_id = ?`).get(Number(req.body.lead_id), SHOP);
  if (!lead) return res.status(404).json({ error: "Lead not found" });
  const dollars = Number(req.body.amount);
  const cents = Math.round(dollars * 100);
  if (!Number.isFinite(dollars) || cents <= 0 || cents > 5_000_000) return res.status(400).json({ error: "Enter the total amount the customer paid." });

  try {
    db.prepare(`UPDATE leads SET call_status = 'completed', completed_at = COALESCE(completed_at, datetime('now')), final_paid_cents = ? WHERE id = ?`).run(cents, lead.id);
    cancelAllJobsForLead(lead.id);
    const result = referrals.markCompleted({ shopId: SHOP, leadId: lead.id, phone: lead.lead_phone, revenueCents: cents });
    const code = referrals.ensureCode(SHOP, lead.lead_phone, lead.lead_name); // they're a customer now
    // Also close out their appointment on the schedule (if they have one) so the grid shows it as done.
    try {
      const appt = db.prepare(`
        SELECT id FROM appointments WHERE lead_id = ? AND kind = 'appointment' AND status IN ('scheduled', 'confirmed')
        ORDER BY ABS(julianday(starts_at) - julianday('now')) LIMIT 1
      `).get(lead.id);
      if (appt) appointments.complete(appt.id, { amountCents: cents });
    } catch (e) { console.error("[Appointments] couldn't mark the appointment completed:", e.message); }
    res.json({ success: true, referral: result.referral ?? null, referral_counted: !!result.changed, code: code?.code ?? null });
  } catch (e) {
    console.error("[Referral] complete failed:", e.message);
    res.status(500).json({ error: "Could not complete appointment" });
  }
});

function friendly(reason) {
  return ({
    invalid_code: "That referral code isn't valid.",
    bad_phone: "That phone number isn't valid.",
    self_referral: "A customer can't refer themselves.",
    not_first_time: "That person has already been a paying customer, so they don't qualify.",
    already_referred: "That person has already been credited to a referral.",
  })[reason] || "Not eligible.";
}

export default router;
