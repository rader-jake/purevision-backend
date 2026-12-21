// Drives the real Express routes against an in-memory DB with Square/Twilio/Google stubbed.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

process.env.DB_PATH = ":memory:";
process.env.MANUAL_ENTRY_SECRET = "test-secret";
process.env.GOOGLE_PRIVATE_KEY = "k"; process.env.GOOGLE_CLIENT_EMAIL = "a@b.c"; process.env.GOOGLE_CALENDAR_ID = "cal";
process.env.TWILIO_ACCOUNT_SID = "ACx"; process.env.TWILIO_AUTH_TOKEN = "t"; process.env.TWILIO_PHONE_NUMBER = "+15550001111";
process.env.SQUARE_ACCESS_TOKEN = "x"; process.env.SQUARE_LOCATION_ID = "L"; process.env.ANTHROPIC_API_KEY = "x";

const SHOP = "pure-vision-tints";
const SECRET = "test-secret";

// ── stubs ───────────────────────────────────────────────────────────────────
const realFetch = globalThis.fetch;
const squareRequests = [], texts = [];
let orderSeq = 0;
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith("http://127.0.0.1")) return realFetch(url, opts);
  if (u.includes("squareup")) {
    squareRequests.push(JSON.parse(opts.body));
    orderSeq++;
    return { ok: true, json: async () => ({ payment_link: { url: `https://square.link/u/T${orderSeq}`, order_id: `ORDER${orderSeq}` } }) };
  }
  if (u.includes("twilio")) {
    const p = new URLSearchParams(opts.body);
    texts.push({ to: p.get("To"), body: p.get("Body") });
    return { json: async () => ({ sid: "SM1", status: "queued" }) };
  }
  return { ok: true, json: async () => ({}) };
};

const { default: express } = await import("express");
const { db } = await import("../db/connection.js");
await import("../db/init.js");
const { gcal } = await import("../services/calendar.js");
const events = [];
gcal.events.insert = async ({ requestBody }) => { events.push(requestBody); return { data: { htmlLink: "x" } }; };
gcal.events.get = async () => { const e = new Error("gone"); e.code = 404; throw e; };
gcal.events.delete = async () => ({});

const { referrals } = await import("../services/referrals.js");
const app = express();
app.use(express.json());
for (const m of ["tools", "admin", "referrals", "appointments", "webhooks"]) app.use((await import(`../routes/${m}.js`)).default);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

const post = async (path, body) => {
  const r = await realFetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const staff = (path, body = {}) => post(path, { secret: SECRET, ...body });

const addLead = (name, phone, extra = {}) =>
  db.prepare(`INSERT INTO leads (shop_id, lead_name, lead_phone, lead_vehicle, lead_special, deposit_paid, call_status)
              VALUES (?, ?, ?, 'Tesla Model 3', 'Ceramic Special', ?, ?)`)
    .run(SHOP, name, phone, extra.paid ?? 0, extra.status ?? "pending").lastInsertRowid;
const lead = (id) => db.prepare(`SELECT * FROM leads WHERE id = ?`).get(id);
const squareWebhook = (orderId, type = "payment.updated") =>
  post("/webhooks/square", { type, data: { object: { payment: { status: "COMPLETED", order_id: orderId } } } });
const bookingBody = (l, extra = {}) => ({ lead_phone: l.phone, lead_name: l.name, appointment_time: "2026-12-05 09:00", quote_total: 299, ...extra });

// A paying customer with a code to share
const refId = addLead("Rita Referrer", "+17135550100", { paid: 1 });
const CODE = referrals.ensureCode(SHOP, "7135550100").code;

describe("regular booking is unchanged (regression)", () => {
  test("no referral code → same response shape, same lead updates, $20 deposit link", async () => {
    addLead("Walk In", "+17135550301");
    const r = await post("/tools/create-deposit-link", bookingBody({ phone: "+17135550301", name: "Walk In" }));
    assert.deepEqual(r.body, { success: true, deposit_url: `https://square.link/u/T${orderSeq}` });
    const l = db.prepare(`SELECT * FROM leads WHERE lead_phone = '+17135550301'`).get();
    assert.equal(l.deposit_sent, 1);
    assert.equal(l.square_order_id, `ORDER${orderSeq}`);
    assert.equal(l.pending_appointment_time, "2026-12-05 09:00");
    assert.equal(squareRequests.at(-1).order.line_items[0].base_price_money.amount, 2000);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM referrals`).get().n, 0);
  });

  test("regular payment confirms the lead, books the calendar with no referral note, and issues a code", async () => {
    const l = db.prepare(`SELECT * FROM leads WHERE lead_phone = '+17135550301'`).get();
    events.length = 0; texts.length = 0;
    await squareWebhook(l.square_order_id);
    assert.equal(lead(l.id).deposit_paid, 1);
    assert.equal(lead(l.id).call_status, "confirmed");
    assert.equal(events.length, 1);
    assert.doesNotMatch(events[0].description, /REFERRAL/);
    assert.ok(texts.some((t) => /deposit is confirmed/.test(t.body)));
    assert.ok(referrals.findCode(SHOP, referrals.ensureCode(SHOP, "7135550301").code), "paying customers get a code");
  });

  test("a duplicate payment event does not re-confirm", async () => {
    const l = db.prepare(`SELECT * FROM leads WHERE lead_phone = '+17135550301'`).get();
    events.length = 0;
    await squareWebhook(l.square_order_id);
    assert.equal(events.length, 0);
  });
});

describe("referral booking", () => {
  let friend;
  test("valid code: pending referral, discount flagged, deposit still $20", async () => {
    friend = { id: addLead("Fran Friend", "+17135550200"), phone: "+17135550200", name: "Fran Friend" };
    const r = await post("/tools/create-deposit-link", bookingBody(friend, { referral_code: CODE.toLowerCase() }));
    assert.equal(r.body.success, true);
    assert.deepEqual(r.body.referral, { applied: true, discount_cents: 2000 });
    assert.equal(squareRequests.at(-1).order.line_items[0].base_price_money.amount, 2000);
    const row = db.prepare(`SELECT * FROM referrals WHERE referred_phone = '7135550200'`).get();
    assert.deepEqual([row.status, row.referrer_phone, row.referred_lead_id, row.source], ["pending", "7135550100", friend.id, "link"]);
  });

  test("refreshing / resubmitting is idempotent", async () => {
    const r = await post("/tools/create-deposit-link", bookingBody(friend, { referral_code: CODE }));
    assert.equal(r.body.referral.applied, true);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM referrals WHERE referred_phone = '7135550200'`).get().n, 1);
  });

  test("payment puts the discount on the calendar event and does NOT count the referral yet", async () => {
    const l = lead(friend.id);
    events.length = 0;
    await squareWebhook(l.square_order_id);
    assert.match(events[0].description, /REFERRAL: \$20 off/);
    assert.equal(db.prepare(`SELECT status FROM referrals WHERE referred_phone = '7135550200'`).get().status, "pending");
    assert.equal(referrals.ensureCode(SHOP, "7135550200"), null, "paying a deposit on a referral isn't a completed job yet");
  });

  test("bad code never blocks the booking", async () => {
    const l = { id: addLead("Bad Code", "+17135550401"), phone: "+17135550401", name: "Bad Code" };
    const r = await post("/tools/create-deposit-link", bookingBody(l, { referral_code: "NOPE99" }));
    assert.equal(r.body.success, true);
    assert.ok(r.body.deposit_url);
    assert.deepEqual(r.body.referral, { applied: false, reason: "invalid_code" });
  });

  test("self-referral and existing customers get a generic 'not_eligible'", async () => {
    const self = await post("/tools/create-deposit-link", bookingBody({ phone: "+17135550100", name: "Rita Referrer" }, { referral_code: CODE }));
    assert.deepEqual(self.body.referral, { applied: false, reason: "not_eligible" });
    const old = await post("/tools/create-deposit-link", bookingBody({ phone: "+17135550301", name: "Walk In" }, { referral_code: CODE }));
    assert.deepEqual(old.body.referral, { applied: false, reason: "not_eligible" });
    assert.equal(self.body.success && old.body.success, true);
  });

  test("a referral system failure never breaks booking", async () => {
    const l = { id: addLead("Broken", "+17135550402"), phone: "+17135550402", name: "Broken" };
    db.exec(`ALTER TABLE referral_codes RENAME TO referral_codes_x`);
    try {
      const r = await post("/tools/create-deposit-link", bookingBody(l, { referral_code: CODE }));
      assert.equal(r.body.success, true);
      assert.ok(r.body.deposit_url);
      assert.deepEqual(r.body.referral, { applied: false, reason: "error" });
    } finally {
      db.exec(`ALTER TABLE referral_codes_x RENAME TO referral_codes`);
    }
  });
});

describe("completion and cancellation", () => {
  test("only staff can complete; referred jobs can't be completed without an amount", async () => {
    const friendLead = db.prepare(`SELECT id FROM leads WHERE lead_phone = '+17135550200'`).get().id;
    assert.equal((await post("/admin/complete-appointment", { secret: "wrong", lead_id: friendLead, amount: 280 })).status, 403);
    const viaStatus = await staff("/admin/update-lead-status", { lead_id: friendLead, status: "completed" });
    assert.equal(viaStatus.status, 409);
    assert.equal(viaStatus.body.amount_required, true);
    assert.equal((await staff("/admin/complete-appointment", { lead_id: friendLead, amount: 0 })).status, 400);
    assert.equal(db.prepare(`SELECT status FROM referrals WHERE referred_phone = '7135550200'`).get().status, "pending");
  });

  test("completing with the amount counts it once, and the friend becomes a customer with a code", async () => {
    const friendLead = db.prepare(`SELECT id FROM leads WHERE lead_phone = '+17135550200'`).get().id;
    const a = await staff("/admin/complete-appointment", { lead_id: friendLead, amount: 279 });
    assert.equal(a.body.referral_counted, true);
    assert.match(a.body.code, /^PV/);
    const again = await staff("/admin/complete-appointment", { lead_id: friendLead, amount: 999 });
    assert.equal(again.body.referral_counted, false);
    const row = db.prepare(`SELECT * FROM referrals WHERE referred_phone = '7135550200'`).get();
    assert.deepEqual([row.status, row.revenue_cents], ["completed", 27900]);
  });

  test("completing a non-referred customer still works through the old status route", async () => {
    const l = addLead("Plain", "+17135550501", { paid: 1, status: "confirmed" });
    assert.equal((await staff("/admin/update-lead-status", { lead_id: l, status: "completed" })).body.success, true);
    assert.equal(lead(l).call_status, "completed");
  });

  test("cancelling a booking voids a pending referral", async () => {
    const l = { id: addLead("Cancel Me", "+17135550601"), phone: "+17135550601", name: "Cancel Me" };
    await post("/tools/create-deposit-link", bookingBody(l, { referral_code: CODE }));
    assert.equal(db.prepare(`SELECT status FROM referrals WHERE referred_phone = '7135550601'`).get().status, "pending");
    const r = await staff("/admin/cancel-appointment", { eventId: "evt1", lead_id: l.id });
    assert.equal(r.body.success, true);
    assert.equal(db.prepare(`SELECT status, void_reason FROM referrals WHERE referred_phone = '7135550601'`).get().status, "void");
  });

  test("a completed refund voids the referral; repeats and non-completed refunds are ignored", async () => {
    const l = { id: addLead("Refund Me", "+17135550701"), phone: "+17135550701", name: "Refund Me" };
    await post("/tools/create-deposit-link", bookingBody(l, { referral_code: CODE }));
    const order = lead(l.id).square_order_id;
    const refund = (status) => post("/webhooks/square", { type: "refund.updated", data: { object: { refund: { order_id: order, status } } } });
    await refund("PENDING");
    assert.equal(db.prepare(`SELECT status FROM referrals WHERE referred_phone = '7135550701'`).get().status, "pending");
    await refund("COMPLETED");
    await refund("COMPLETED");
    assert.equal(db.prepare(`SELECT status, void_reason FROM referrals WHERE referred_phone = '7135550701'`).get().void_reason, "refunded");
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM referral_events WHERE type = 'void'`).get().n >= 1, true);
  });
});

describe("public validate endpoint", () => {
  test("reveals nothing about the referrer or existing customers", async () => {
    const ok = await post("/referral/validate", { code: CODE });
    assert.deepEqual(ok.body, { valid: true, discount_cents: 2000 });
    assert.deepEqual((await post("/referral/validate", { code: "ZZZZZZ" })).body, { valid: false, reason: "invalid_code" });
    // existing customer's phone + a real code must look the same as a self-referral
    const a = await post("/referral/validate", { code: CODE, phone: "7135550301" });
    const b = await post("/referral/validate", { code: CODE, phone: "7135550100" });
    assert.deepEqual(a.body, { valid: false, reason: "not_eligible" });
    assert.deepEqual(b.body, a.body);
    assert.deepEqual((await post("/referral/validate", { code: CODE, phone: "7135559999" })).body, { valid: true, discount_cents: 2000 });
  });

  test("is rate limited", async () => {
    let last;
    for (let i = 0; i < 35; i++) last = await post("/referral/validate", { code: "AAAAAA" });
    assert.equal(last.status, 429);
  });
});

describe("staff endpoints", () => {
  test("all require the secret", async () => {
    for (const p of ["overview", "customer", "search", "attribute", "void", "backfill", "import-customers", "past-customers", "remove-past-customer"]) {
      assert.equal((await post(`/admin/referrals/${p}`, { secret: "nope" })).status, 403, p);
      assert.equal((await post(`/admin/referrals/${p}`, {})).status, 403, p);
    }
  });

  test("search finds customers by name or phone, and only customers", async () => {
    addLead("Lead Only", "+17135550888");
    assert.equal((await staff("/admin/referrals/search", { q: "rita" })).body.customers[0].phone, "7135550100");
    assert.equal((await staff("/admin/referrals/search", { q: "555-0100" })).body.customers.length, 1);
    assert.equal((await staff("/admin/referrals/search", { q: "Lead Only" })).body.customers.length, 0);
    assert.equal((await staff("/admin/referrals/search", { q: "%" })).body.customers.length, 0);
  });

  test("manual attribution works once and refuses ineligible people", async () => {
    const l = addLead("Walkin Friend", "+17135550902");
    const ok = await staff("/admin/referrals/attribute", { referrer_phone: "7135550100", lead_id: l });
    assert.equal(ok.body.referral.source, "admin");
    const dup = await staff("/admin/referrals/attribute", { referrer_phone: "7135550100", lead_id: l });
    assert.equal(dup.body.referral.id, ok.body.referral.id, "same referrer again is idempotent");
    const stranger = await staff("/admin/referrals/attribute", { referrer_phone: "7135550999", lead_id: l });
    assert.equal(stranger.status, 400);
    const old = await staff("/admin/referrals/attribute", { referrer_phone: "7135550100", lead_id: addLead("Old", "+17135550301") });
    assert.equal(old.status, 409);
  });

  test("a friend who isn't in the system yet can be added by name and phone, with no text sent", async () => {
    texts.length = 0;
    const before = db.prepare(`SELECT COUNT(*) AS n FROM leads`).get().n;
    const r = await staff("/admin/referrals/attribute", { referrer_phone: "7135550100", friend: { name: "  Brand New  ", phone: "(832) 555-0777" } });
    assert.equal(r.body.success, true);
    assert.equal(r.body.referral.source, "admin");
    const l = lead(r.body.lead_id);
    assert.deepEqual([l.lead_name, l.lead_phone, l.shop_id, l.call_status], ["Brand New", "+18325550777", SHOP, "pending"]);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM leads`).get().n, before + 1);
    assert.equal(texts.length, 0, "adding a friend must never text them");
    // same person again: reuses the lead, doesn't duplicate
    const again = await staff("/admin/referrals/attribute", { referrer_phone: "7135550100", friend: { name: "Brand New", phone: "8325550777" } });
    assert.equal(again.body.lead_id, r.body.lead_id);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM leads`).get().n, before + 1);
  });

  test("an ineligible friend is rejected and leaves no stray lead", async () => {
    const before = db.prepare(`SELECT COUNT(*) AS n FROM leads`).get().n;
    const r = await staff("/admin/referrals/attribute", { referrer_phone: "7135550100", friend: { name: "Rita Again", phone: "7135550100" } });
    assert.equal(r.status, 409);
    const old = await staff("/admin/referrals/attribute", { referrer_phone: "7135550100", friend: { name: "Walk In", phone: "7135550301" } });
    assert.equal(old.status, 409);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM leads`).get().n, before);
  });

  test("bad friend details and missing choices are 400s", async () => {
    for (const body of [{ friend: { name: "", phone: "8325550888" } }, { friend: { name: "X", phone: "123" } }, {}]) {
      assert.equal((await staff("/admin/referrals/attribute", { referrer_phone: "7135550100", ...body })).status, 400);
    }
  });

  test("imported past customers show up in search and the past-customer list, and can be undone", async () => {
    await staff("/admin/referrals/import-customers", { customers: [{ name: "Searchable Sam", phone: "832-555-0222" }] });
    const found = await staff("/admin/referrals/search", { q: "searchable" });
    assert.equal(found.body.customers[0].phone, "8325550222");
    const list = await staff("/admin/referrals/past-customers");
    const sam = list.body.customers.find((c) => c.phone === "8325550222");
    assert.match(sam.link, /referral-booking\?ref=PV/);
    assert.equal((await post("/admin/referrals/past-customers", { secret: "nope" })).status, 403);
    assert.equal((await staff("/admin/referrals/remove-past-customer", { phone: "8325550222" })).body.codeRemoved, true);
    assert.equal((await staff("/admin/referrals/remove-past-customer", { phone: "8325550222" })).status, 404);
    assert.equal((await staff("/admin/referrals/search", { q: "searchable" })).body.customers.length, 0);
  });

  test("overview and customer history add up, with a shareable link", async () => {
    const o = await staff("/admin/referrals/overview");
    assert.equal(o.body.summary.completed, 1);
    assert.equal(o.body.summary.revenue_cents, 27900);
    assert.equal(o.body.top_referrers[0].name, "Rita Referrer");
    const c = await staff("/admin/referrals/customer", { phone: "(713) 555-0100" });
    assert.equal(c.body.code, CODE);
    assert.equal(c.body.link, `https://www.purevisionhtx.com/referral-booking?ref=${CODE}`);
    assert.ok(c.body.made.length >= 1);
  });

  test("import adds past customers who then get codes", async () => {
    const r = await staff("/admin/referrals/import-customers", { customers: [{ name: "Old Pal", phone: "832-555-0001" }, { name: "Bad", phone: "x" }] });
    assert.deepEqual([r.body.added, r.body.skipped], [1, 1]);
    assert.ok(referrals.findCode(SHOP, (await staff("/admin/referrals/customer", { phone: "8325550001" })).body.code));
  });
});
