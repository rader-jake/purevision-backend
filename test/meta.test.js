// Meta tracking: the real booking, payment and tracking routes, with Meta, Square and Twilio stubbed.
import { test, describe, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";

process.env.DB_PATH = ":memory:";
process.env.GOOGLE_PRIVATE_KEY = "k"; process.env.GOOGLE_CLIENT_EMAIL = "a@b.c"; process.env.GOOGLE_CALENDAR_ID = "cal";
process.env.TWILIO_ACCOUNT_SID = "ACx"; process.env.TWILIO_AUTH_TOKEN = "tok"; process.env.TWILIO_PHONE_NUMBER = "+15550001111";
process.env.SQUARE_ACCESS_TOKEN = "x"; process.env.SQUARE_LOCATION_ID = "L"; process.env.ANTHROPIC_API_KEY = "x";
process.env.META_CAPI_ACCESS_TOKEN = "meta-token-under-test";
delete process.env.META_TEST_EVENT_CODE; delete process.env.SQUARE_WEBHOOK_ENFORCE; delete process.env.JAKE_PHONE;

const realFetch = globalThis.fetch;
const meta = [];   // events received by the fake Meta
const squareBodies = [];
const logged = [];
let orderSeq = 0;
let metaDown = false;
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith("http://127.0.0.1")) return realFetch(url, opts);
  if (u.startsWith("https://graph.facebook.com")) {
    if (metaDown) throw new Error(`connect failed ${u}`);
    const body = JSON.parse(opts.body);
    meta.push({ url: u, ...body.data[0], test_event_code: body.test_event_code });
    return { ok: true, status: 200, json: async () => ({ events_received: 1 }) };
  }
  if (u.includes("squareup")) {
    squareBodies.push(JSON.parse(opts.body));
    const id = `ORDER${++orderSeq}`;
    return { ok: true, json: async () => ({ payment_link: { url: `https://sq.test/${id}`, order_id: id } }) };
  }
  if (u.includes("twilio")) return { json: async () => ({ sid: `SM${Math.random()}`, status: "queued" }) };
  return { ok: true, json: async () => ({}) };
};
for (const level of ["log", "warn", "error"]) console[level] = (...a) => logged.push(a.join(" "));

const express = (await import("express")).default;
const { db } = await import("../db/connection.js");
await import("../db/init.js");
const app = express();
app.use(express.json({ verify: (req, _res, buf) => { if (req.path === "/webhooks/square") req.rawBody = buf.toString("utf8"); } }));
for (const r of ["../routes/tools.js", "../routes/webhooks.js", "../routes/meta.js"]) app.use((await import(r)).default);
const server = http.createServer(app).listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

const settle = () => new Promise((r) => setTimeout(r, 60));
const post = async (path, body, headers = {}) => {
  const res = await realFetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  await settle();
  return { status: res.status, ...json };
};
const pay = (orderId) => post("/webhooks/square", { type: "payment.updated", data: { object: { payment: { status: "COMPLETED", order_id: orderId } } } });
const status = async (id) => (await realFetch(`${base}/meta/booking-status?b=${id}`)).json();
const sha = (v) => crypto.createHash("sha256").update(v).digest("hex");
const named = (n) => meta.filter((e) => e.event_name === n);
const centralDay = (offset) => new Date(Date.now() + offset * 86400000).toLocaleDateString("en-CA", { timeZone: "America/Chicago" });

let phoneSeq = 0;
/** Walks the booking page's two calls and returns what it got back. */
async function book({ track = true, value = 299, days = 3, phone } = {}) {
  const who = phone ?? `+1832555${String(++phoneSeq).padStart(4, "0")}`;
  const bookingId = crypto.randomUUID();
  const tracking = { booking_id: bookingId, track, email: "Dana@Example.com ", fbp: "fb.1.1.2", fbc: "fb.1.1.abc", source_url: "https://www.purevisionhtx.com/tesla",
    landing_url: "https://www.purevisionhtx.com/tesla?utm_source=fb", utm_source: "fb", utm_campaign: "tesla-launch", utm_content: "video-a" };
  await post("/webhook/sms-only/pure-vision-tints", { first_name: "Dana Reyes", phone: who, source: "booking_page",
    "Vehicle Information": "2024 Tesla Model 3", lead_special_override: "Tesla Ceramic Special", meta: { ...tracking, lead: true } });
  const link = await post("/tools/create-deposit-link", { lead_name: "Dana Reyes", lead_phone: who, lead_vehicle: "2024 Tesla Model 3",
    lead_special: "Tesla Ceramic Special", quote_total: value, appointment_time: `${centralDay(days)} 10:00`, source_url: tracking.source_url, meta: tracking });
  return { bookingId, phone: who, orderId: link.deposit_url.split("/").pop(), link };
}

beforeEach(() => { meta.length = 0; logged.length = 0; metaDown = false; });

describe("website booking events", () => {
  test("Lead and InitiateCheckout share the booking id; contact details are hashed, browser ids are not", async () => {
    const b = await book();
    const [lead] = named("Lead"), [checkout] = named("InitiateCheckout");
    assert.equal(lead.event_id, `${b.bookingId}-lead`);
    assert.equal(checkout.event_id, `${b.bookingId}-checkout`);
    assert.equal(named("Purchase").length, 0);
    assert.match(lead.url, /\/v21\.0\/3090696731262136\/events/);
    assert.equal(lead.action_source, "website");
    assert.deepEqual(lead.user_data.em, [sha("dana@example.com")]);
    assert.deepEqual(lead.user_data.ph, [sha(b.phone.replace("+", ""))]);
    assert.deepEqual(lead.user_data.fn, [sha("dana")]);
    assert.deepEqual(lead.user_data.ln, [sha("reyes")]);
    assert.equal(lead.user_data.fbp, "fb.1.1.2");
    assert.equal(lead.user_data.fbc, "fb.1.1.abc");
    const row = db.prepare(`SELECT lead_email, utm_source, utm_campaign, utm_content FROM leads WHERE lead_phone = ?`).get(b.phone);
    assert.deepEqual(row, { lead_email: "dana@example.com", utm_source: "fb", utm_campaign: "tesla-launch", utm_content: "video-a" });
  });

  test("the deposit link sends the customer back to the confirmation page", async () => {
    const b = await book();
    assert.equal(squareBodies.at(-1).checkout_options.redirect_url, `https://www.purevisionhtx.com/booking-confirmed?b=${b.bookingId}`);
    assert.deepEqual(await status(b.bookingId), { paid: false });
  });

  test("Purchase is sent once, with the quoted price, however often Square repeats itself", async () => {
    const b = await book({ value: 449 });
    await Promise.all([pay(b.orderId), pay(b.orderId)]);
    await pay(b.orderId);
    const purchases = named("Purchase");
    assert.equal(purchases.length, 1);
    assert.equal(purchases[0].event_id, `${b.bookingId}-purchase`);
    assert.deepEqual(purchases[0].custom_data, { currency: "USD", value: 449, deposit: 20, content_name: "Tesla Ceramic Special" });
    assert.equal(logged.filter((l) => l.includes("CONFIRMED! Deposit paid")).length, 1);
    assert.deepEqual(await status(b.bookingId), { paid: true, track: true, value: 449, content_name: "Tesla Ceramic Special" });
  });

  test("a returning customer's second deposit is booked and reported", async () => {
    const first = await book({ days: 3 });
    await pay(first.orderId);
    db.prepare(`UPDATE appointments SET status = 'completed' WHERE lead_id = (SELECT id FROM leads WHERE lead_phone = ?)`).run(first.phone);
    meta.length = 0;
    const second = await book({ days: 6, phone: first.phone });
    await pay(second.orderId);
    assert.equal(named("Purchase").length, 1);
    const dates = db.prepare(`SELECT date FROM appointments WHERE lead_id = (SELECT id FROM leads WHERE lead_phone = ?) ORDER BY date`).all(first.phone).map((r) => r.date);
    assert.deepEqual(dates, [centralDay(3), centralDay(6)]);
  });

  test("referral bookings are booked but never reported", async () => {
    const b = await book({ track: false });
    await pay(b.orderId);
    assert.equal(meta.length, 0);
    assert.equal((await status(b.bookingId)).track, false);
  });

  test("a page loaded before this release still reports its Purchase", async () => {
    const link = await post("/tools/create-deposit-link", { lead_name: "Old Page", lead_phone: "+18325559000", quote_total: 299,
      appointment_time: `${centralDay(4)} 12:00`, source_url: "https://www.purevisionhtx.com/", fbp: "fb.1.9.9" });
    await pay(link.deposit_url.split("/").pop());
    assert.equal(named("Purchase").length, 1);
    assert.equal(squareBodies.at(-1).checkout_options, undefined);
  });

  test("a payment that didn't start on the website reports nothing", async () => {
    await pay("IN-SHOP-SALE");
    assert.equal(meta.length, 0);
  });

  test("if Meta is down the booking still confirms, the token isn't logged, and a repeat notice retries", async () => {
    const b = await book();
    metaDown = true;
    await pay(b.orderId);
    assert.ok(logged.some((l) => l.includes("CONFIRMED! Deposit paid")));
    assert.ok(!logged.some((l) => l.includes("meta-token-under-test")));
    metaDown = false;
    await pay(b.orderId);
    assert.equal(named("Purchase").length, 1);
  });

  test("META_TEST_EVENT_CODE is added when set", async () => {
    process.env.META_TEST_EVENT_CODE = "TEST123";
    try {
      await book();
      assert.ok(meta.length && meta.every((e) => e.test_event_code === "TEST123"));
    } finally { delete process.env.META_TEST_EVENT_CODE; }
  });
});

describe("public tracking endpoint", () => {
  const view = { event_name: "ViewContent", event_id: "abcd1234-view", content_name: "Tesla Ceramic Tint Special", value: 299, meta: { source_url: "https://www.purevisionhtx.com/tesla" } };
  const ours = { origin: "https://www.purevisionhtx.com" };

  test("sends ViewContent for our site only", async () => {
    assert.equal((await post("/meta/event", view, ours)).status, 202);
    assert.deepEqual(named("ViewContent")[0].custom_data, { content_name: "Tesla Ceramic Tint Special", value: 299, currency: "USD" });
    assert.equal((await post("/meta/event", view, { origin: "https://elsewhere.test" })).status, 403);
  });

  test("cannot be used to send a Purchase or Lead", async () => {
    for (const event_name of ["Purchase", "Lead"]) assert.equal((await post("/meta/event", { ...view, event_name }, ours)).status, 400);
    assert.equal(meta.length, 0);
  });
});

describe("Square signature", () => {
  const body = JSON.stringify({ type: "test.event" });
  const sign = (key) => crypto.createHmac("sha256", key).update("https://shop.example.test/webhooks/square" + body).digest("base64");

  test("is logged, and only enforced when switched on", async () => {
    process.env.SQUARE_WEBHOOK_SECRET = "sig-key";
    process.env.SQUARE_WEBHOOK_URL = "https://shop.example.test/webhooks/square";
    assert.equal((await post("/webhooks/square", body, { "x-square-hmacsha256-signature": sign("wrong") })).status, 200);
    assert.ok(logged.some((l) => l.includes("Signature FAILED (signature mismatch)")));
    process.env.SQUARE_WEBHOOK_ENFORCE = "1";
    try {
      assert.equal((await post("/webhooks/square", body, { "x-square-hmacsha256-signature": sign("wrong") })).status, 403);
      assert.equal((await post("/webhooks/square", body, { "x-square-hmacsha256-signature": sign("sig-key") })).status, 200);
    } finally { delete process.env.SQUARE_WEBHOOK_ENFORCE; delete process.env.SQUARE_WEBHOOK_SECRET; }
  });
});
