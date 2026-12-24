// Text delivery tracking and the Today page: the real routes against an in-memory database, with
// Twilio and Google Calendar stubbed.
import { test, describe, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";

process.env.DB_PATH = ":memory:";
process.env.MANUAL_ENTRY_SECRET = "test-secret";
process.env.GOOGLE_PRIVATE_KEY = "k"; process.env.GOOGLE_CLIENT_EMAIL = "a@b.c"; process.env.GOOGLE_CALENDAR_ID = "cal";
process.env.TWILIO_ACCOUNT_SID = "ACx"; process.env.TWILIO_AUTH_TOKEN = "tok"; process.env.TWILIO_PHONE_NUMBER = "+15550001111";
process.env.TWILIO_WEBHOOK_BASE_URL = "https://shop.example.test";
process.env.SQUARE_ACCESS_TOKEN = "x"; process.env.SQUARE_LOCATION_ID = "L"; process.env.ANTHROPIC_API_KEY = "x";

const SHOP = "pure-vision-tints";
const SECRET = "test-secret";

const realFetch = globalThis.fetch;
const sent = [];
let sidSeq = 0;
let twilioRefuses = null;
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith("http://127.0.0.1")) return realFetch(url, opts);
  if (u.includes("twilio")) {
    sent.push(Object.fromEntries(new URLSearchParams(opts.body)));
    if (twilioRefuses) return { json: async () => twilioRefuses };
    return { json: async () => ({ sid: `SM${++sidSeq}`, status: "queued" }) };
  }
  return { ok: true, json: async () => ({}) };
};

const { default: express } = await import("express");
const { db } = await import("../db/connection.js");
await import("../db/init.js");
const { gcal } = await import("../services/calendar.js");
gcal.events.insert = async () => ({ data: { id: `g${Math.random()}` } });
gcal.events.patch = async ({ eventId }) => ({ data: { id: eventId } });
gcal.events.delete = async () => ({});
const { appointments, setClockForTests } = await import("../services/appointments.js");
const { sendSMS } = await import("../services/sms.js");
const { buildToday } = await import("../services/today.js");
const { schedulingFor } = await import("../config/scheduling.js");

const app = express();
app.use(express.json());
for (const m of ["appointments", "webhooks"]) app.use((await import(`../routes/${m}.js`)).default);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

const post = async (path, body) => {
  const r = await realFetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

/** A status callback signed the way Twilio signs it. */
async function receipt(params, { forged = false } = {}) {
  const url = "https://shop.example.test/webhook/sms/status";
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join("");
  const signature = crypto.createHmac("sha1", forged ? "wrong" : "tok").update(data).digest("base64");
  const r = await realFetch(`${base}/webhook/sms/status`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": signature },
    body: new URLSearchParams(params),
  });
  return r.status;
}

const delivery = (sid) => db.prepare(`SELECT * FROM sms_deliveries WHERE sid = ?`).get(sid);
let phoneSeq = 0;
function addLead(name, extra = {}) {
  const phone = `+1713555${String(++phoneSeq).padStart(4, "0")}`;
  const id = Number(db.prepare(`INSERT INTO leads (shop_id, lead_name, lead_phone, lead_vehicle, call_status) VALUES (?, ?, ?, 'Tesla Model 3', ?)`)
    .run(extra.shopId ?? SHOP, name, phone, extra.status ?? "pending").lastInsertRowid);
  return { id, phone, name };
}
const say = (lead, direction, body, ago = "-1 hour") =>
  Number(db.prepare(`INSERT INTO sms_messages (lead_id, direction, body, created_at) VALUES (?, ?, ?, datetime('now', ?))`).run(lead.id, direction, body, ago).lastInsertRowid);
const today = () => buildToday({ db, appointments, shopId: SHOP, cfg: schedulingFor(SHOP), now: new Date(), callbackConfigured: true });

beforeEach(() => {
  setClockForTests(null);
  twilioRefuses = null;
  sent.length = 0;
  for (const t of ["appointments", "appointment_reminders", "appointment_events", "leads", "sms_messages", "sms_deliveries", "attention_dismissals", "voice_calls"]) {
    db.prepare(`DELETE FROM ${t}`).run();
  }
});

describe("delivery tracking", () => {
  test("every text asks Twilio for a receipt and is logged against the customer", async () => {
    const lead = addLead("Ana");
    await sendSMS(lead.phone, "hello", SHOP);
    assert.equal(sent[0].StatusCallback, "https://shop.example.test/webhook/sms/status");
    const row = delivery("SM" + sidSeq);
    assert.equal(row.lead_id, lead.id);
    assert.equal(row.status, "queued");
  });

  test("a receipt updates the status, and a late 'sent' can't undo 'delivered'", async () => {
    const lead = addLead("Ben");
    await sendSMS(lead.phone, "hello", SHOP);
    const sid = "SM" + sidSeq;
    assert.equal(await receipt({ MessageSid: sid, MessageStatus: "delivered", To: lead.phone }), 204);
    assert.equal(await receipt({ MessageSid: sid, MessageStatus: "sent", To: lead.phone }), 204);
    assert.equal(delivery(sid).status, "delivered");
  });

  test("a forged receipt is rejected and changes nothing", async () => {
    const lead = addLead("Cam");
    await sendSMS(lead.phone, "hello", SHOP);
    const sid = "SM" + sidSeq;
    assert.equal(await receipt({ MessageSid: sid, MessageStatus: "undelivered", ErrorCode: "30007" }, { forged: true }), 403);
    assert.equal(delivery(sid).status, "queued");
  });

  test("an undelivered text shows up with a plain reason, and clears once one gets through", async () => {
    const lead = addLead("Dee");
    await sendSMS(lead.phone, "reminder", SHOP);
    await receipt({ MessageSid: "SM" + sidSeq, MessageStatus: "undelivered", ErrorCode: "30007", To: lead.phone });
    let t = today();
    assert.equal(t.attention.failed_texts.length, 1);
    assert.match(t.attention.failed_texts[0].reason, /spam/);
    assert.equal(t.health.texting.failed_today, 1);

    await sendSMS(lead.phone, "again", SHOP);
    t = today();
    assert.equal(t.attention.failed_texts.length, 0);
  });

  test("a send Twilio refuses outright is recorded too", async () => {
    const lead = addLead("Eli");
    twilioRefuses = { code: 21610, message: "unsubscribed" };
    const r = await sendSMS(lead.phone, "hello", SHOP);
    assert.equal(r.success, false);
    const [item] = today().attention.failed_texts;
    assert.match(item.reason, /STOP/);
  });

  test("an appointment's text timeline shows what happened to each text", async () => {
    setClockForTests("2027-05-20T17:00:00Z");
    const lead = addLead("Fay");
    const { appointment } = await appointments.book({ shopId: SHOP, leadId: lead.id, date: "2027-05-25", startTime: "10:00", notify: "confirmation" });
    await receipt({ MessageSid: "SM" + sidSeq, MessageStatus: "undelivered", ErrorCode: "30005" });
    const r = await post("/admin/appointments/detail", { secret: SECRET, id: appointment.id });
    const confirmation = r.body.texts.find((t) => t.kind === "confirmation");
    assert.equal(confirmation.delivery_status, "undelivered");
    assert.match(confirmation.delivery_error, /doesn't exist/);
    await appointments.idle();
  });
});

describe("today page", () => {
  const todayStr = () => today().date;

  test("lists customers who spoke last, but not the ones who need no answer", async () => {
    const waiting = addLead("Gia"); say(waiting, "outbound", "Hi", "-2 hours"); say(waiting, "inbound", "How much for a windshield?");
    const answered = addLead("Hal"); say(answered, "inbound", "Hi", "-2 hours"); say(answered, "outbound", "Hello!");
    const justNow = addLead("Ivy"); say(justNow, "inbound", "Hey", "-1 minutes");
    const stopped = addLead("Jo"); say(stopped, "inbound", "STOP");
    const signedOff = addLead("Lu"); say(signedOff, "inbound", "Thanks!");
    const elsewhere = addLead("Kim", { shopId: "another-shop" }); say(elsewhere, "inbound", "Hi there");
    assert.deepEqual(today().attention.waiting.map((w) => w.name), ["Gia"]);
  });

  test("Done hides a message, and a new one brings the customer back", async () => {
    const lead = addLead("Lee"); say(lead, "inbound", "let me think about it", "-2 hours");
    const [item] = today().attention.waiting;
    assert.equal((await post("/admin/today/dismiss", { secret: SECRET, key: item.key })).status, 200);
    assert.equal(today().attention.waiting.length, 0);
    say(lead, "inbound", "actually can you do Saturday?");
    assert.equal(today().attention.waiting.length, 1);
  });

  test("missed calls drop off once someone calls back", () => {
    const lead = addLead("Mo");
    const call = (direction, status) => db.prepare(`INSERT INTO voice_calls (direction, status, shop_id, lead_id, phone) VALUES (?, ?, ?, ?, ?)`)
      .run(direction, status, SHOP, lead.id, lead.phone);
    call("inbound", "missed");
    assert.equal(today().attention.missed_calls.length, 1);
    call("outbound", "answered");
    assert.equal(today().attention.missed_calls.length, 0);
  });

  test("counts today's seats and flags appointments that were never marked off", async () => {
    const date = todayStr();
    const lead = addLead("Ned");
    await appointments.book({ shopId: SHOP, leadId: lead.id, date, startTime: "10:00", allowPast: true });
    appointments.block(SHOP, date, 18);
    db.prepare(`UPDATE appointments SET starts_at = ? WHERE lead_id = ?`).run(new Date(Date.now() - 4 * 3_600_000).toISOString(), lead.id);
    const t = today();
    assert.equal(t.summary.booked, 1);
    assert.equal(t.summary.capacity, 8); // 5 slots × 2, less the blocked slot
    assert.deepEqual(t.attention.unmarked.map((a) => a.customer_name), ["Ned"]);
    assert.equal(t.attention.unconfirmed.length, 0);
    await appointments.idle();
  });

  test("needs the staff secret, and only clears items it knows", async () => {
    assert.equal((await post("/admin/today", { secret: "nope" })).status, 403);
    assert.equal((await post("/admin/today/dismiss", { secret: "nope", key: "reply:1" })).status, 403);
    assert.equal((await post("/admin/today/dismiss", { secret: SECRET, key: "appointment:1" })).status, 400);
    const r = await post("/admin/today", { secret: SECRET });
    assert.equal(r.status, 200);
    assert.ok(r.body.health.reminders);
  });
});

describe("after-the-job texts", () => {
  // Noon Central, Thursday May 20 2027: inside texting hours.
  const NOON = "2027-05-20T17:00:00Z";
  async function finished(name, date = "2027-05-17") {
    setClockForTests(NOON);
    const lead = addLead(name);
    const { appointment } = await appointments.book({ shopId: SHOP, leadId: lead.id, date, startTime: "10:00", allowPast: true });
    appointments.complete(appointment.id);
    await appointments.idle();
    sent.length = 0;
    return { lead, id: appointment.id };
  }
  const draft = (id, kind) => post("/admin/follow-ups/draft", { secret: SECRET, id, kind });
  const send = (id, kind, body, again) => post("/admin/follow-ups/send", { secret: SECRET, id, kind, body, again });

  test("from day 3 the review text says the windows can come down; before that it doesn't", async () => {
    const old = await finished("Ola");
    const fresh = await finished("Pam", "2027-05-19");
    assert.match((await draft(old.id, "review")).body.body, /roll your windows down/);
    assert.doesNotMatch((await draft(fresh.id, "review")).body.body, /roll your windows/);
  });

  test("the review text never offers a reward; the referral text carries their own link and STOP", async () => {
    const { id } = await finished("Quin");
    const review = (await draft(id, "review")).body.body;
    assert.doesNotMatch(review, /raffle|\$\d|entry|entries/i);
    const referral = (await draft(id, "referral")).body.body;
    assert.match(referral, /referral-booking\?ref=PV/);
    assert.match(referral, /\$20 off/);
    assert.match(referral, /Reply STOP/);
  });

  test("sends the approved wording once, shows it on Today, and only repeats when asked to", async () => {
    const { id, lead } = await finished("Rae");
    const first = await send(id, "review", "Custom words from Jordy");
    assert.equal(first.body.notice.status, "sent");
    assert.equal(sent[0].Body, "Custom words from Jordy");
    assert.equal(sent[0].To, lead.phone);

    const dup = await send(id, "review", "Again");
    assert.equal(dup.status, 409);
    assert.equal(dup.body.code, "already_sent");
    assert.equal((await send(id, "review", "Again", true)).status, 200);
    assert.equal(sent.length, 2);

    const t = buildToday({ db, appointments, shopId: SHOP, cfg: schedulingFor(SHOP), now: new Date(NOON) });
    const row = t.after_job.find((r) => r.id === id);
    assert.equal(row.review.status, "sent");
    assert.equal(row.referral, null);
    assert.equal(row.days_since, 3);
  });

  test("outside texting hours it waits for 8 AM, then goes out", async () => {
    const { id } = await finished("Sol");
    setClockForTests("2027-05-21T04:00:00Z"); // 11 PM Central
    const r = await send(id, "referral", "Late night words");
    assert.equal(r.body.notice.status, "deferred");
    assert.equal(sent.length, 0);
    setClockForTests("2027-05-21T13:05:00Z"); // 8:05 AM
    await appointments.processDue();
    assert.equal(sent[0].Body, "Late night words");
  });

  test("refuses jobs that aren't done, opted-out customers, empty text and strangers", async () => {
    setClockForTests(NOON);
    const lead = addLead("Ty");
    const { appointment } = await appointments.book({ shopId: SHOP, leadId: lead.id, date: "2027-05-25", startTime: "10:00" });
    assert.equal((await draft(appointment.id, "review")).body.code, "not_completed");

    const done = await finished("Uma");
    assert.equal((await send(done.id, "review", "   ")).status, 400);
    assert.equal((await send(done.id, "newsletter", "hi")).status, 400);
    db.prepare(`UPDATE leads SET call_status = 'opted_out' WHERE id = ?`).run(done.lead.id);
    assert.equal((await send(done.id, "review", "hi")).body.code, "opted_out");
    assert.equal((await post("/admin/follow-ups/send", { secret: "no", id: done.id, kind: "review", body: "hi" })).status, 403);
    assert.equal(sent.length, 0);
    await appointments.idle();
  });
});
