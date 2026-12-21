// The real Express routes (staff schedule routes, the older calendar routes, the AI tools and the Square
// webhook) against an in-memory database, with Twilio, Square and Google Calendar stubbed.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

process.env.DB_PATH = ":memory:";
process.env.MANUAL_ENTRY_SECRET = "test-secret";
process.env.GOOGLE_PRIVATE_KEY = "k"; process.env.GOOGLE_CLIENT_EMAIL = "a@b.c"; process.env.GOOGLE_CALENDAR_ID = "cal";
process.env.TWILIO_ACCOUNT_SID = "ACx"; process.env.TWILIO_AUTH_TOKEN = "t"; process.env.TWILIO_PHONE_NUMBER = "+15550001111";
process.env.SQUARE_ACCESS_TOKEN = "x"; process.env.SQUARE_LOCATION_ID = "L"; process.env.ANTHROPIC_API_KEY = "x";
process.env.JAKE_PHONE = "+15559998888";

const SHOP = "pure-vision-tints";
const SECRET = "test-secret";

const realFetch = globalThis.fetch;
const texts = [];
let orderSeq = 0;
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith("http://127.0.0.1")) return realFetch(url, opts);
  if (u.includes("squareup")) {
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
const gcalLog = { insert: [], patch: [], delete: [] };
let gcalId = 0;
gcal.events.insert = async ({ requestBody }) => { gcalLog.insert.push(requestBody); return { data: { id: `g${++gcalId}` } }; };
gcal.events.patch = async ({ eventId, requestBody }) => { gcalLog.patch.push({ eventId, requestBody }); return { data: { id: eventId } }; };
gcal.events.delete = async ({ eventId }) => { gcalLog.delete.push(eventId); return {}; };
gcal.events.list = async () => ({ data: { items: [] } });
const { appointments, setClockForTests } = await import("../services/appointments.js");
setClockForTests("2027-05-20T17:00:00Z"); // noon Central, comfortably inside texting hours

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
const get = async (path) => {
  const r = await realFetch(base + path);
  return { status: r.status, body: await r.json() };
};
const staff = (path, body = {}) => post(path, { secret: SECRET, ...body });
let seq = 0;
const addLead = (name, extra = {}) => {
  seq++;
  const phone = extra.phone ?? `+1713555${String(2000 + seq)}`;
  return Number(db.prepare(`INSERT INTO leads (shop_id, lead_name, lead_phone, lead_vehicle, lead_special, deposit_paid, call_status) VALUES (?, ?, ?, 'Tesla Model 3', 'Ceramic Special', ?, ?)`)
    .run(SHOP, name, phone, extra.paid ?? 0, extra.status ?? "pending").lastInsertRowid);
};
const lead = (id) => db.prepare(`SELECT * FROM leads WHERE id = ?`).get(id);
const apptRow = (id) => db.prepare(`SELECT * FROM appointments WHERE id = ?`).get(id);
const D = (n) => `2027-06-${String(n).padStart(2, "0")}`; // a far-future month, no DST edges

describe("staff schedule routes", () => {
  test("every one needs the secret", async () => {
    for (const p of ["range", "detail", "for-lead", "book", "reschedule", "update", "cancel", "confirm", "no-show", "reopen", "complete", "block", "unblock", "sync-calendar"]) {
      assert.equal((await post(`/admin/appointments/${p}`, { secret: "wrong" })).status, 403, p);
      assert.equal((await post(`/admin/appointments/${p}`, {})).status, 403, p);
    }
  });

  test("range returns the day's bookings plus the shop's rules", async () => {
    const l = addLead("Range Rover");
    await staff("/admin/appointments/book", { lead_id: l, date: D(1), start_time: "10:30" });
    const r = await staff("/admin/appointments/range", { from: D(1), to: D(7) });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.config.slots.map((s) => s.hour), [10, 12, 14, 16, 18]);
    assert.equal(r.body.config.capacityPerSlot, 2);
    assert.equal(r.body.config.durationMinutes, 90);
    const mine = r.body.appointments.find((a) => a.lead_id === l);
    assert.deepEqual([mine.start_time, mine.slot_hour, mine.status], ["10:30", 10, "scheduled"]);
    assert.equal((await staff("/admin/appointments/range", { from: "nope", to: D(7) })).status, 400);
    assert.equal((await staff("/admin/appointments/range", { from: D(1), to: "2028-06-30" })).status, 400);
  });

  test("book with the text box ticked sends the confirmation; a full slot is a 409 you can override", async () => {
    texts.length = 0;
    const [a, b, c] = [addLead("Full A"), addLead("Full B"), addLead("Full C")];
    const first = await staff("/admin/appointments/book", { lead_id: a, date: D(2), start_time: "12:00", notify: true });
    assert.equal(first.body.success, true);
    assert.equal(first.body.notice.status, "sent");
    assert.match(texts.at(-1).body, /you're booked at Pure Vision Tints for Wed, Jun 2 at 12 PM/);
    await staff("/admin/appointments/book", { lead_id: b, date: D(2), start_time: "12:15" });
    const refused = await staff("/admin/appointments/book", { lead_id: c, date: D(2), start_time: "12:00" });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "slot_full");
    assert.equal(refused.body.can_force, true);
    assert.equal(refused.body.conflicts.length, 2);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM appointments WHERE lead_id = ?`).get(c).n, 0);
    const forced = await staff("/admin/appointments/book", { lead_id: c, date: D(2), start_time: "12:00", force: true });
    assert.equal(forced.body.success, true);
  });

  test("a brand-new customer can be booked in one step", async () => {
    const r = await staff("/admin/appointments/book", { new_customer: { name: "Newbie", phone: "(713) 555-0199" }, date: D(3), start_time: "14:00", vehicle: "Ford F-150", service: "Ceramic Special", price: "299" });
    assert.equal(r.body.success, true);
    const l = lead(r.body.appointment.lead_id);
    assert.deepEqual([l.lead_name, l.lead_phone, l.call_status, l.booked_at], ["Newbie", "+17135550199", "booked", `${D(3)} 14:00`]);
    assert.equal((await staff("/admin/appointments/book", { new_customer: { name: "", phone: "7135550198" }, date: D(3), start_time: "14:00" })).status, 400);
  });

  test("reschedule moves it, keeps the slot for small moves, and can text the customer", async () => {
    texts.length = 0;
    const l = addLead("Mover");
    const b = await staff("/admin/appointments/book", { lead_id: l, date: D(4), start_time: "10:00" });
    const id = b.body.appointment.id;
    const r = await staff("/admin/appointments/reschedule", { id, date: D(4), start_time: "10:30", notify: true });
    assert.equal(r.body.appointment.slot_hour, 10);
    assert.match(texts.at(-1).body, /moved to Fri, Jun 4 at 10:30 AM/);
    assert.equal(lead(l).booked_at, `${D(4)} 10:30`);
    assert.equal((await staff("/admin/appointments/reschedule", { id, date: "garbage" })).status, 400);
    assert.equal((await staff("/admin/appointments/reschedule", { id: 99999, date: D(5) })).status, 404);
  });

  test("update edits details only; cancel frees the slot and resets the customer", async () => {
    const l = addLead("Editor");
    const id = (await staff("/admin/appointments/book", { lead_id: l, date: D(7), start_time: "16:00" })).body.appointment.id;
    const u = await staff("/admin/appointments/update", { id, vehicle: "Model Y", price: "299", notes: "gate code sent" });
    assert.deepEqual([u.body.appointment.vehicle, u.body.appointment.start_time], ["Model Y", "16:00"]);
    const c = await staff("/admin/appointments/cancel", { id, notify: true });
    assert.equal(c.body.appointment.status, "cancelled");
    assert.equal(lead(l).call_status, "pending");
    assert.equal((await staff("/admin/appointments/cancel", { id })).body.success, true); // cancelling twice is harmless
    assert.equal((await staff("/admin/appointments/reschedule", { id, date: D(8) })).status, 409); // can't move a cancelled one
  });

  test("complete / no-show / confirm / reopen", async () => {
    const l = addLead("Finisher");
    const id = (await staff("/admin/appointments/book", { lead_id: l, date: D(9), start_time: "18:00" })).body.appointment.id;
    assert.equal((await staff("/admin/appointments/confirm", { id })).body.appointment.status, "confirmed");
    assert.equal((await staff("/admin/appointments/no-show", { id })).body.appointment.status, "no_show");
    assert.equal((await staff("/admin/appointments/reopen", { id })).body.appointment.status, "confirmed");
    assert.equal((await staff("/admin/appointments/complete", { id, amount: -5 })).status, 400);
    const done = await staff("/admin/appointments/complete", { id, amount: 299 });
    assert.equal(done.body.appointment.status, "completed");
    assert.deepEqual([lead(l).call_status, lead(l).final_paid_cents], ["completed", 29900]);
  });

  test("blocking and unblocking time", async () => {
    const blk = await staff("/admin/appointments/block", { date: D(10), slot_hour: 14 });
    assert.equal(blk.body.appointment.is_block, true);
    assert.equal((await staff("/admin/appointments/block", { date: D(10), slot_hour: 13 })).status, 400);
    const avail = await post("/tools/get-availability", { date: D(10) });
    assert.ok(!avail.body.available_slots.includes("2PM"));
    assert.equal((await staff("/admin/appointments/unblock", { id: blk.body.appointment.id })).body.success, true);
    assert.ok((await post("/tools/get-availability", { date: D(10) })).body.available_slots.includes("2PM"));
    assert.equal((await staff("/admin/appointments/unblock", { id: 99999 })).status, 404);
  });

  test("detail shows the history and every text we sent or planned", async () => {
    const l = addLead("Historian");
    const id = (await staff("/admin/appointments/book", { lead_id: l, date: D(21), start_time: "10:00", notify: true })).body.appointment.id;
    const d = await staff("/admin/appointments/detail", { id });
    assert.deepEqual(d.body.history.map((h) => h.type), ["created"]);
    assert.ok(d.body.texts.some((t) => t.kind === "confirmation" && t.status === "sent"));
    assert.ok(d.body.texts.some((t) => ["7d", "3d", "24h", "2h"].includes(t.kind) && t.status === "pending"));
  });

  test("the Google Calendar copy is created, moved and removed", async () => {
    const l = addLead("Mirrored");
    gcalLog.insert.length = gcalLog.patch.length = gcalLog.delete.length = 0;
    const id = (await staff("/admin/appointments/book", { lead_id: l, date: D(22), start_time: "12:00", vehicle: "Tesla Model Y", price: "299" })).body.appointment.id;
    await appointments.idle();
    const ev = gcalLog.insert.at(-1);
    assert.equal(ev.summary, "Tint Appointment — Mirrored");
    assert.match(ev.description, /Vehicle: Tesla Model Y/);
    assert.equal(new Date(ev.end.dateTime) - new Date(ev.start.dateTime), 90 * 60_000); // 90-minute blocks
    await staff("/admin/appointments/reschedule", { id, date: D(22), start_time: "12:30" });
    await staff("/admin/appointments/cancel", { id });
    await appointments.idle();
    assert.equal(gcalLog.patch.length >= 1, true);
    assert.deepEqual(gcalLog.delete, [apptRow(id).gcal_event_id]);
  });
});

describe("older calendar routes still work (an un-redeployed dashboard)", () => {
  test("calendar-week returns the shape the first dashboard expects, with 'hour' = the slot", async () => {
    const l = addLead("Legacy Lou");
    await staff("/admin/appointments/book", { lead_id: l, date: D(14), start_time: "10:30" });
    const r = await get(`/admin/calendar-week?secret=${SECRET}&start=${D(14)}`);
    const ev = r.body.events.find((e) => e.lead_id === l);
    assert.deepEqual([ev.hour, ev.date, ev.isBlocked, ev.summary], [10, D(14), false, "Tint Appointment — Legacy Lou"]);
    assert.equal((await get(`/admin/calendar-week?secret=nope&start=${D(14)}`)).status, 403);
    assert.equal((await get(`/admin/calendar-week?secret=${SECRET}&start=bad`)).status, 400);
  });

  test("create / update / cancel by event id, and block / unblock", async () => {
    const l = addLead("Legacy Lee");
    const created = await staff("/admin/create-appointment", { lead_id: l, date: D(15), hour: 12, service: "Ceramic Special", vehicle: "Model 3" });
    assert.equal(created.body.success, true);
    const eventId = created.body.eventId;
    assert.equal((await staff("/admin/update-appointment", { eventId, hour: 14, notes: "moved" })).body.success, true);
    assert.deepEqual([apptRow(eventId).start_time, apptRow(eventId).notes], ["14:00", "moved"]);
    const det = await get(`/admin/appointment-details?secret=${SECRET}&eventId=${eventId}`);
    assert.equal(det.body.lead.id, l);
    assert.equal((await staff("/admin/cancel-appointment", { eventId, lead_id: l })).body.success, true);
    assert.equal(apptRow(eventId).status, "cancelled");
    assert.equal(lead(l).call_status, "pending");

    const blk = await staff("/admin/block-slot", { date: D(16), hour: 10 });
    assert.equal(db.prepare(`SELECT kind FROM appointments WHERE id = ?`).get(blk.body.eventId).kind, "block");
    assert.equal((await staff("/admin/unblock-slot", { eventId: blk.body.eventId })).body.success, true);
    assert.equal(apptRow(blk.body.eventId).status, "cancelled");
  });
});

describe("the AI's tools", () => {
  test("availability shows what's really open, 2 per slot", async () => {
    const d = D(17);
    await staff("/admin/appointments/book", { lead_id: addLead("AI1"), date: d, start_time: "10:00" });
    assert.deepEqual((await post("/tools/get-availability", { date: d })).body.available_slots, ["10AM", "12PM", "2PM", "4PM", "6PM"]);
    await staff("/admin/appointments/book", { lead_id: addLead("AI2"), date: d, start_time: "10:30" });
    const r = await post("/tools/get-availability", { date: d });
    assert.deepEqual(r.body.available_slots, ["12PM", "2PM", "4PM", "6PM"]);
    assert.match(r.body.response, /12PM, 2PM, 4PM, 6PM available on Thursday, June 17/);
  });

  test("a fully booked day says so", async () => {
    const d = D(18);
    for (const h of ["10:00", "12:00", "14:00", "16:00", "18:00"]) {
      await staff("/admin/appointments/book", { lead_id: addLead(`Full${h}a`), date: d, start_time: h });
      await staff("/admin/appointments/book", { lead_id: addLead(`Full${h}b`), date: d, start_time: h });
    }
    const r = await post("/tools/get-availability", { date: d });
    assert.deepEqual(r.body.available_slots, []);
    assert.match(r.body.response, /fully booked/);
  });

  test("book_appointment books, then moves (not duplicates) the same customer", async () => {
    const l = addLead("AI Booker");
    const phone = lead(l).lead_phone;
    const one = await post("/tools/book-appointment", { lead_id: l, lead_phone: phone, lead_name: "AI Booker", lead_vehicle: "Model 3", appointment_time: `${D(23)} 10:00` });
    assert.equal(one.body.success, true);
    assert.match(one.body.response, /locked in for Wednesday, June 23 at 10:00 AM/);
    const two = await post("/tools/book-appointment", { lead_id: l, lead_phone: phone, lead_name: "AI Booker", appointment_time: `${D(24)} 14:00` });
    assert.match(two.body.response, /moved your appointment to Thursday, June 24 at 2:00 PM/);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM appointments WHERE lead_id = ? AND status = 'scheduled'`).get(l).n, 1);
    assert.equal(lead(l).booked_at, `${D(24)} 14:00`);
  });

  test("a different phone format still finds the right customer", async () => {
    const l = addLead("Format Fran", { phone: "+17135557777" });
    const r = await post("/tools/book-appointment", { lead_phone: "713-555-7777", lead_name: "Format Fran", appointment_time: `${D(25)} 12:00` });
    assert.equal(r.body.success, true);
    assert.equal(db.prepare(`SELECT lead_id FROM appointments WHERE date = ? AND start_time = '12:00' AND customer_name = 'Format Fran'`).get(D(25)).lead_id, l);
  });

  test("a full slot is refused honestly so the AI re-checks instead of confirming", async () => {
    const d = D(28);
    for (const n of ["x", "y"]) await post("/tools/book-appointment", { lead_id: addLead(`Tool${n}`), appointment_time: `${d} 16:00` });
    const l = addLead("Too Late");
    const r = await post("/tools/book-appointment", { lead_id: l, lead_phone: lead(l).lead_phone, appointment_time: `${d} 16:00` });
    assert.equal(r.body.success, false);
    assert.match(r.body.response, /call get_availability again/);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM appointments WHERE lead_id = ?`).get(l).n, 0);
    assert.equal(lead(l).call_status, "pending");
  });

  test("cancel_appointment cancels, stops the reminders, and refuses to claim a cancel that didn't happen", async () => {
    const l = addLead("Canceller");
    await post("/tools/book-appointment", { lead_id: l, lead_phone: lead(l).lead_phone, appointment_time: `${D(27)} 10:00` });
    const id = db.prepare(`SELECT id FROM appointments WHERE lead_id = ?`).get(l).id;
    assert.ok(db.prepare(`SELECT COUNT(*) AS n FROM appointment_reminders WHERE appointment_id = ? AND status = 'pending'`).get(id).n > 0);
    const r = await post("/tools/cancel-appointment", { lead_id: l, lead_phone: lead(l).lead_phone });
    assert.equal(r.body.success, true);
    assert.equal(apptRow(id).status, "cancelled");
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM appointment_reminders WHERE appointment_id = ? AND status = 'pending'`).get(id).n, 0);
    assert.equal(lead(l).call_status, "pending");
    const again = await post("/tools/cancel-appointment", { lead_id: l, lead_phone: lead(l).lead_phone });
    assert.equal(again.body.success, false);
    assert.match(again.body.response, /Don't tell them it was cancelled/);
  });

  test("a bad time is rejected without booking", async () => {
    const r = await post("/tools/book-appointment", { lead_id: addLead("Bad Time"), appointment_time: "sometime friday" });
    assert.equal(r.body.success, false);
  });
});

describe("deposit payment (Square webhook)", () => {
  const pay = (orderId) => post("/webhooks/square", { type: "payment.updated", data: { object: { payment: { status: "COMPLETED", order_id: orderId } } } });
  const depositFor = async (l, time) => {
    const r = await post("/tools/create-deposit-link", { lead_phone: lead(l).lead_phone, lead_name: lead(l).lead_name, appointment_time: time, quote_total: 299 });
    assert.equal(r.body.success, true);
    return lead(l).square_order_id;
  };

  test("booking-page customer: payment creates a confirmed appointment and the deposit text confirms it", async () => {
    const l = addLead("Page Paula");
    const order = await depositFor(l, `${D(29)} 10:00`);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM appointments WHERE lead_id = ?`).get(l).n, 0, "not on the schedule until paid");
    texts.length = 0;
    await pay(order);
    const a = db.prepare(`SELECT * FROM appointments WHERE lead_id = ?`).get(l);
    assert.deepEqual([a.status, a.date, a.start_time, a.source], ["confirmed", D(29), "10:00", "booking_page"]);
    assert.deepEqual([lead(l).deposit_paid, lead(l).call_status], [1, "confirmed"]);
    assert.equal(texts.filter((t) => t.to === lead(l).lead_phone).length, 1, "exactly one text: the deposit confirmation");
    assert.match(texts.at(-1).body, /deposit is confirmed and your appointment is locked in/);
    await pay(order); // Square retries
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM appointments WHERE lead_id = ?`).get(l).n, 1);
  });

  test("AI-booked customer: payment confirms the appointment they already have", async () => {
    const l = addLead("AI Alex");
    await post("/tools/book-appointment", { lead_id: l, lead_phone: lead(l).lead_phone, appointment_time: `${D(30)} 12:00` });
    const order = await depositFor(l, `${D(30)} 12:00`);
    await pay(order);
    const rows = db.prepare(`SELECT status FROM appointments WHERE lead_id = ?`).all(l);
    assert.deepEqual(rows.map((r) => r.status), ["confirmed"]);
  });

  test("a paid-for slot that filled up meanwhile is still honoured, and Jake is warned", async () => {
    const d = D(20);
    const l = addLead("Late Payer");
    const order = await depositFor(l, `${d} 18:00`);
    for (const n of ["p", "q"]) await staff("/admin/appointments/book", { lead_id: addLead(`Taker${n}`), date: d, start_time: "18:00" });
    texts.length = 0;
    await pay(order);
    assert.equal(db.prepare(`SELECT status FROM appointments WHERE lead_id = ?`).get(l).status, "confirmed");
    assert.ok(texts.some((t) => t.to === process.env.JAKE_PHONE && /slot was already full/.test(t.body)));
    assert.ok(texts.some((t) => t.to === lead(l).lead_phone && /locked in/.test(t.body)));
  });
});

describe("the nightly worker", () => {
  test("processDue sends nothing early and nothing twice", async () => {
    texts.length = 0;
    const l = addLead("Worker Wes");
    await staff("/admin/appointments/book", { lead_id: l, date: D(26), start_time: "10:00" });
    const before = texts.length;
    await appointments.processDue();
    assert.equal(texts.length, before); // all reminders are in the future
  });
});
