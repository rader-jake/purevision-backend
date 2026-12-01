import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { ensureReferralSchema } from "../db/referral-schema.js";
import { createReferralService, ReferralError, phoneKey, normalizeCode } from "../services/referral-core.js";

const SHOP = "pure-vision-tints";

function setup(opts) {
  const db = new Database(":memory:");
  // Only the lead columns the referral engine reads.
  db.exec(`CREATE TABLE leads (
    id INTEGER PRIMARY KEY AUTOINCREMENT, shop_id TEXT NOT NULL, lead_name TEXT, lead_phone TEXT,
    call_status TEXT DEFAULT 'pending', deposit_paid INTEGER DEFAULT 0, created_at TEXT DEFAULT (datetime('now')))`);
  ensureReferralSchema(db);
  const svc = createReferralService(db, opts);
  const lead = (name, phone, extra = {}) =>
    db.prepare(`INSERT INTO leads (shop_id, lead_name, lead_phone, call_status, deposit_paid) VALUES (?, ?, ?, ?, ?)`)
      .run(extra.shop ?? SHOP, name, phone, extra.status ?? "pending", extra.paid ?? 0).lastInsertRowid;
  return { db, svc, lead };
}
const assertReason = (fn, reason) =>
  assert.throws(fn, (e) => e instanceof ReferralError && e.reason === reason, `expected ReferralError(${reason})`);

describe("helpers", () => {
  test("phoneKey keeps the last 10 digits and rejects junk", () => {
    assert.equal(phoneKey("+1 (713) 408-6089"), "7134086089");
    assert.equal(phoneKey("713-408-6089"), "7134086089");
    assert.equal(phoneKey("unknown"), null);
    assert.equal(phoneKey("12345"), null);
    assert.equal(phoneKey(null), null);
  });
  test("normalizeCode forgives case, spaces and dashes", () => {
    assert.equal(normalizeCode(" pv-8k 42 "), "PV8K42");
  });
});

describe("codes", () => {
  let t; beforeEach(() => { t = setup(); });

  test("only existing customers get a code; it is permanent", () => {
    const stranger = t.lead("Stranger", "+17135550001");
    assert.equal(t.svc.ensureCode(SHOP, "+17135550001"), null, "a lead with no paid deposit is not a customer");
    t.db.prepare(`UPDATE leads SET deposit_paid = 1 WHERE id = ?`).run(stranger);
    const a = t.svc.ensureCode(SHOP, "(713) 555-0001");
    assert.match(a.code, /^PV[2-9A-HJ-NP-Z]{4}$/);
    assert.equal(a.name, "Stranger");
    assert.equal(t.svc.ensureCode(SHOP, "+1 713 555 0001").code, a.code, "same person, any phone format, same code");
  });

  test("completed jobs and imported customers also qualify", () => {
    t.lead("Done", "7135550002", { status: "completed" });
    t.svc.importKnownCustomers(SHOP, [{ phone: "713-555-0003", name: "Old Timer" }, { phone: "nope" }]);
    assert.ok(t.svc.ensureCode(SHOP, "7135550002"));
    assert.equal(t.svc.ensureCode(SHOP, "7135550003").name, "Old Timer");
  });

  test("codes are unique even when the generator collides", () => {
    const seq = [0, 0, 0, 0, /* collides with first */ 0, 0, 0, 0, 1, 1, 1, 1];
    let i = 0;
    const s = setup({ randomInt: () => seq[i++ % seq.length] });
    s.lead("A", "7135550011", { paid: 1 });
    s.lead("B", "7135550012", { paid: 1 });
    const a = s.svc.ensureCode(SHOP, "7135550011"), b = s.svc.ensureCode(SHOP, "7135550012");
    assert.notEqual(a.code, b.code);
  });

  test("backfill is idempotent and skips non-customers", () => {
    t.lead("P1", "7135550021", { paid: 1 });
    t.lead("P2", "7135550022", { status: "completed" });
    t.lead("Lead", "7135550023");
    assert.deepEqual(t.svc.backfillCodes(SHOP), { customers: 2, created: 2 });
    assert.deepEqual(t.svc.backfillCodes(SHOP), { customers: 2, created: 0 });
  });

  test("codes are per shop", () => {
    t.lead("Other", "7135550031", { paid: 1, shop: "apex" });
    assert.equal(t.svc.ensureCode(SHOP, "7135550031"), null);
  });
});

describe("past customers: list and undo", () => {
  test("lists imported customers with their code, and undo removes a mistaken one", () => {
    const t = setup();
    t.svc.importKnownCustomers(SHOP, [{ phone: "713-555-0301", name: "Mistake Friend" }, { phone: "713-555-0302", name: "Real Past" }]);
    t.svc.backfillCodes(SHOP);
    const list = t.svc.listKnownCustomers(SHOP);
    assert.deepEqual(list.map((c) => c.name).sort(), ["Mistake Friend", "Real Past"]);
    assert.ok(list.every((c) => /^PV/.test(c.code) && c.referrals === 0));

    assert.deepEqual(t.svc.removeKnownCustomer(SHOP, "(713) 555-0301"), { removed: true, codeRemoved: true });
    assert.equal(t.svc.isExistingCustomer(SHOP, "7135550301"), false, "no longer counted as an existing customer");
    assert.equal(t.svc.removeKnownCustomer(SHOP, "7135550301").reason, "not_found");
    assert.equal(t.svc.listKnownCustomers(SHOP).length, 1);
  });

  test("a mistakenly imported friend can get the discount again after undo", () => {
    const t = setup();
    t.lead("Referrer", "7135550100", { paid: 1 });
    const code = t.svc.ensureCode(SHOP, "7135550100").code;
    t.svc.importKnownCustomers(SHOP, [{ phone: "7135550200", name: "Fran" }]);
    assert.equal(t.svc.checkEligibility(SHOP, code, "7135550200").reason, "not_first_time");
    t.svc.removeKnownCustomer(SHOP, "7135550200");
    assert.equal(t.svc.checkEligibility(SHOP, code, "7135550200").ok, true);
  });

  test("keeps the code if they've referred anyone or are a customer another way", () => {
    const t = setup();
    t.svc.importKnownCustomers(SHOP, [{ phone: "7135550301", name: "Referrer Pal" }, { phone: "7135550302", name: "Also Paid" }]);
    const pal = t.svc.ensureCode(SHOP, "7135550301").code;
    t.svc.ensureCode(SHOP, "7135550302");
    t.lead("Also Paid", "7135550302", { paid: 1 });
    t.svc.attach({ shopId: SHOP, code: pal, phone: "7135550999" });
    assert.equal(t.svc.removeKnownCustomer(SHOP, "7135550301").codeRemoved, false);
    assert.equal(t.svc.removeKnownCustomer(SHOP, "7135550302").codeRemoved, false);
    assert.ok(t.svc.findCode(SHOP, pal), "their link still works");
  });
});

describe("eligibility and attach", () => {
  let t, code;
  beforeEach(() => {
    t = setup();
    t.lead("Referrer", "+17135550100", { paid: 1 });
    code = t.svc.ensureCode(SHOP, "7135550100").code;
  });

  test("unknown codes and bad phones are rejected without detail", () => {
    assert.deepEqual(t.svc.validateCode(SHOP, "ZZZZZZ"), { ok: false, reason: "invalid_code" });
    assert.equal(t.svc.checkEligibility(SHOP, code, "abc").reason, "bad_phone");
    assert.equal(t.svc.validateCode(SHOP, code.toLowerCase()).ok, true);
    assert.deepEqual(Object.keys(t.svc.validateCode(SHOP, code)).sort(), ["code", "discountCents", "ok"]);
  });

  test("a new person gets the $20 discount and a pending referral", () => {
    const leadId = t.lead("Friend", "7135550200");
    const r = t.svc.attach({ shopId: SHOP, code, phone: "713-555-0200", leadId });
    assert.equal(r.status, "pending");
    assert.equal(r.discount_cents, 2000);
    assert.equal(r.referrer_phone, "7135550100");
    assert.equal(r.referred_phone, "7135550200");
  });

  test("no self-referrals, in any phone format", () => {
    assertReason(() => t.svc.attach({ shopId: SHOP, code, phone: "+1 (713) 555-0100" }), "self_referral");
  });

  test("existing customers are not first-time (paid, completed, or imported)", () => {
    t.lead("Paid", "7135550201", { paid: 1 });
    t.lead("Done", "7135550202", { status: "completed" });
    t.svc.importKnownCustomers(SHOP, [{ phone: "7135550203" }]);
    for (const p of ["7135550201", "7135550202", "7135550203"]) {
      assertReason(() => t.svc.attach({ shopId: SHOP, code, phone: p }), "not_first_time");
    }
  });

  test("attaching twice is idempotent: one referral row", () => {
    const l = t.lead("Friend", "7135550200");
    const a = t.svc.attach({ shopId: SHOP, code, phone: "7135550200", leadId: l });
    const b = t.svc.attach({ shopId: SHOP, code, phone: "7135550200", leadId: l });
    assert.equal(a.id, b.id);
    assert.equal(t.db.prepare(`SELECT COUNT(*) AS n FROM referrals`).get().n, 1);
  });

  test("paying their own deposit does not make the referred person 'not first-time'", () => {
    const l1 = t.lead("Friend", "7135550200");
    t.svc.attach({ shopId: SHOP, code, phone: "7135550200", leadId: l1 });
    t.db.prepare(`UPDATE leads SET deposit_paid = 1 WHERE id = ?`).run(l1);
    // rebooks under a brand-new lead after paying
    const l2 = t.lead("Friend", "+17135550200");
    const again = t.svc.attach({ shopId: SHOP, code, phone: "7135550200", leadId: l2 });
    assert.equal(again.referred_lead_id, l2);
    assert.equal(t.db.prepare(`SELECT COUNT(*) AS n FROM referrals`).get().n, 1);
  });

  test("a second, different code cannot redeem for the same person", () => {
    t.lead("Other", "7135550101", { paid: 1 });
    const other = t.svc.ensureCode(SHOP, "7135550101").code;
    t.svc.attach({ shopId: SHOP, code, phone: "7135550200" });
    assertReason(() => t.svc.attach({ shopId: SHOP, code: other, phone: "7135550200" }), "already_referred");
  });

  test("the database itself refuses a duplicate active referral", () => {
    t.svc.attach({ shopId: SHOP, code, phone: "7135550200" });
    assert.throws(() =>
      t.db.prepare(`INSERT INTO referrals (program_id, shop_id, code, referrer_phone, referred_phone, discount_cents)
                    VALUES (1, ?, ?, '7135550100', '7135550200', 2000)`).run(SHOP, code), /UNIQUE/);
  });

  test("the database refuses a self-referral even if code were bypassed", () => {
    assert.throws(() =>
      t.db.prepare(`INSERT INTO referrals (program_id, shop_id, code, referrer_phone, referred_phone, discount_cents)
                    VALUES (1, ?, ?, '7135550100', '7135550100', 2000)`).run(SHOP, code), /CHECK/);
  });

  test("an inactive program rejects every code", () => {
    t.db.prepare(`UPDATE referral_programs SET active = 0 WHERE shop_id = ?`).run(SHOP);
    assert.equal(t.svc.validateCode(SHOP, code).reason, "invalid_code");
  });

  test("the discount comes from the program, not the code", () => {
    t.db.prepare(`UPDATE referral_programs SET discount_cents = 3500 WHERE shop_id = ?`).run(SHOP);
    assert.equal(t.svc.attach({ shopId: SHOP, code, phone: "7135550200" }).discount_cents, 3500);
  });
});

describe("completion, cancellation, refunds", () => {
  let t, code, leadId;
  beforeEach(() => {
    t = setup();
    t.lead("Referrer", "7135550100", { paid: 1 });
    code = t.svc.ensureCode(SHOP, "7135550100").code;
    leadId = t.lead("Friend", "7135550200");
    t.svc.attach({ shopId: SHOP, code, phone: "7135550200", leadId });
  });

  test("counts only when completed and paid, and only once", () => {
    assert.equal(t.svc.summary(SHOP).completed, 0);
    const first = t.svc.markCompleted({ shopId: SHOP, leadId, revenueCents: 27900 });
    assert.equal(first.changed, true);
    const second = t.svc.markCompleted({ shopId: SHOP, leadId, revenueCents: 99900 });
    assert.deepEqual([second.changed, second.reason], [false, "already_completed"]);
    const s = t.svc.summary(SHOP);
    assert.equal(s.completed, 1);
    assert.equal(s.revenue_cents, 27900, "a duplicate event must not change revenue");
    assert.equal(s.discount_redeemed_cents, 2000);
  });

  test("works from just the phone number, and rejects bad amounts", () => {
    assertReason(() => t.svc.markCompleted({ shopId: SHOP, leadId, revenueCents: 0 }), "bad_amount");
    assertReason(() => t.svc.markCompleted({ shopId: SHOP, leadId, revenueCents: 12.5 }), "bad_amount");
    assert.equal(t.svc.markCompleted({ shopId: SHOP, phone: "+1 713 555 0200", revenueCents: 30000 }).changed, true);
  });

  test("a non-referred customer completing is a harmless no-op", () => {
    const other = t.lead("Walk-in", "7135550999");
    assert.deepEqual(t.svc.markCompleted({ shopId: SHOP, leadId: other, revenueCents: 29900 }), { changed: false, reason: "no_referral" });
  });

  test("cancelling voids a pending referral and lets them be referred again", () => {
    t.db.prepare(`UPDATE leads SET deposit_paid = 1 WHERE id = ?`).run(leadId);
    assert.equal(t.svc.voidReferral({ shopId: SHOP, leadId, reason: "cancelled" }).changed, true);
    assert.equal(t.svc.voidReferral({ shopId: SHOP, leadId, reason: "cancelled" }).changed, false, "voiding twice is a no-op");
    assert.equal(t.svc.summary(SHOP).total, 0);
    const retry = t.lead("Friend", "7135550200");
    assert.equal(t.svc.attach({ shopId: SHOP, code, phone: "7135550200", leadId: retry }).status, "pending");
  });

  test("a refund after completion removes the referral from the totals", () => {
    t.svc.markCompleted({ shopId: SHOP, leadId, revenueCents: 27900 });
    t.svc.voidReferral({ shopId: SHOP, leadId, reason: "refunded" });
    const s = t.svc.summary(SHOP);
    assert.deepEqual([s.completed, s.revenue_cents, s.void], [0, 0, 1]);
  });

  test("a friend whose service completed becomes a customer with their own code", () => {
    assert.equal(t.svc.ensureCode(SHOP, "7135550200"), null, "pending referral alone does not make them a customer");
    t.svc.markCompleted({ shopId: SHOP, leadId, revenueCents: 27900 });
    t.db.prepare(`UPDATE leads SET call_status = 'completed', deposit_paid = 1 WHERE id = ?`).run(leadId);
    assert.ok(t.svc.ensureCode(SHOP, "7135550200"));
  });

  test("after a void, their earlier paid deposit still does not disqualify them", () => {
    t.db.prepare(`UPDATE leads SET deposit_paid = 1 WHERE id = ?`).run(leadId);
    t.svc.voidReferral({ shopId: SHOP, leadId, reason: "cancelled" });
    assert.equal(t.svc.isExistingCustomer(SHOP, "7135550200"), false);
    assert.equal(t.svc.checkEligibility(SHOP, code, "7135550200").ok, true);
  });

  test("but a paid deposit from an unrelated earlier lead does", () => {
    t.lead("Friend (old)", "+17135550200", { paid: 1 });
    t.svc.voidReferral({ shopId: SHOP, leadId, reason: "cancelled" });
    assert.equal(t.svc.checkEligibility(SHOP, code, "7135550200").reason, "not_first_time");
  });

  test("every change is in the audit log", () => {
    t.svc.markCompleted({ shopId: SHOP, leadId, revenueCents: 27900 });
    const types = t.db.prepare(`SELECT type FROM referral_events ORDER BY id`).all().map((r) => r.type);
    assert.deepEqual(types, ["created", "completed"]);
  });
});

describe("reporting", () => {
  test("summary, top referrers and history add up", () => {
    const t = setup();
    t.lead("Ann", "7135550100", { paid: 1 });
    t.lead("Bob", "7135550101", { paid: 1 });
    const ann = t.svc.ensureCode(SHOP, "7135550100").code;
    const bob = t.svc.ensureCode(SHOP, "7135550101").code;
    const f1 = t.lead("F1", "7135550201"), f2 = t.lead("F2", "7135550202"), f3 = t.lead("F3", "7135550203");
    t.svc.attach({ shopId: SHOP, code: ann, phone: "7135550201", leadId: f1 });
    t.svc.attach({ shopId: SHOP, code: ann, phone: "7135550202", leadId: f2 });
    t.svc.attach({ shopId: SHOP, code: bob, phone: "7135550203", leadId: f3 });
    t.svc.markCompleted({ shopId: SHOP, leadId: f1, revenueCents: 30000 });
    t.svc.markCompleted({ shopId: SHOP, leadId: f3, revenueCents: 25000 });

    const s = t.svc.summary(SHOP);
    assert.deepEqual([s.total, s.pending, s.completed, s.revenue_cents, s.discount_redeemed_cents, s.discount_pending_cents],
      [3, 1, 2, 55000, 4000, 2000]);
    const top = t.svc.topReferrers(SHOP);
    assert.deepEqual(top.map((r) => [r.name, r.referrals, r.completed, r.revenue_cents]), [["Ann", 2, 1, 30000], ["Bob", 1, 1, 25000]]);
    const hist = t.svc.listReferrals(SHOP, { referrerPhone: "(713) 555-0100" });
    assert.equal(hist.length, 2);
    assert.ok(hist.every((r) => r.referrer_name === "Ann"));
  });
});
