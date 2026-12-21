// The scheduling engine against an in-memory database, with a fake clock, fake SMS and fake calendar.
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";
const { db } = await import("../db/connection.js");
await import("../db/init.js");
const { createAppointmentService, SchedulingError } = await import("../services/appointments-core.js");
const { planReminders } = await import("../services/reminder-policy.js");
const { schedulingFor } = await import("../config/scheduling.js");
const { zonedDateTime } = await import("../services/tz.js");
const { renderMessage } = await import("../services/appointment-messages.js");

const SHOP = "pure-vision-tints";

// Monday 21 Dec 2026, 9:00 AM Central (CST = UTC-6)
const T0 = new Date("2026-12-21T15:00:00Z");
let clock = T0;
const setClock = (iso) => { clock = new Date(iso); };

let sent = [];
let smsOk = true;
const calls = { sync: [], remove: [] };
let mirrorFails = false;

const svc = createAppointmentService({
  db,
  now: () => clock,
  sendSMS: async (to, body) => {
    sent.push({ to, body });
    return smsOk ? { success: true } : { success: false, error: "Twilio said no" };
  },
  mirror: {
    sync: async (row) => {
      if (mirrorFails) throw new Error("google down");
      calls.sync.push(row.id);
      return { eventId: row.gcal_event_id ?? `evt${row.id}` };
    },
    remove: async (row) => { calls.remove.push(row.id); },
  },
  hooks: {
    onCancelled: ({ lead }) => { hookLog.push(["cancelled", lead?.id]); },
    beforeComplete: ({ lead, amountCents }) => {
      if (lead?.lead_name === "Referred Rita" && !amountCents) throw new SchedulingError("amount_required", "need amount");
    },
    onCompleted: () => ({ referral_counted: true }),
  },
});
let hookLog = [];

let phoneSeq = 0;
function addLead(name, extra = {}) {
  phoneSeq++;
  const phone = extra.phone ?? `+1713555${String(1000 + phoneSeq)}`;
  const info = db.prepare(`INSERT INTO leads (shop_id, lead_name, lead_phone, lead_vehicle, lead_special, call_status, deposit_paid) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(SHOP, name, phone, extra.vehicle ?? "Tesla Model 3", "Ceramic Special", extra.status ?? "pending", extra.paid ?? 0);
  return Number(info.lastInsertRowid);
}
const lead = (id) => db.prepare(`SELECT * FROM leads WHERE id = ?`).get(id);
const book = (leadId, date, startTime, extra = {}) => svc.book({ shopId: SHOP, leadId, date, startTime, ...extra });
const texts = (apptId) => db.prepare(`SELECT kind, status, send_at FROM appointment_reminders WHERE appointment_id = ? ORDER BY send_at, id`).all(apptId);
// processDue works across the whole (shared) test database; look only at the rows of one appointment.
const runFor = async (apptId) => {
  const mine = new Set(db.prepare(`SELECT id FROM appointment_reminders WHERE appointment_id = ?`).all(apptId).map((r) => r.id));
  const out = [];
  for (let i = 0; i < 20; i++) { // each tick handles at most 25 rows; keep going until nothing is due
    const batch = await svc.processDue();
    if (!batch.length) break;
    out.push(...batch.filter((r) => mine.has(r.id)));
  }
  return out;
};
const rejects = (p, code) => assert.rejects(p, (e) => e instanceof SchedulingError && e.code === code, `expected ${code}`);

beforeEach(() => { setClock(T0); sent = []; smsOk = true; mirrorFails = false; hookLog = []; });

describe("slots and capacity", () => {
  test("an off-slot time counts against the slot at or before it", () => {
    const cfg = schedulingFor(SHOP);
    for (const [t, slot] of [["10:00", 10], ["10:15", 10], ["10:30", 10], ["11:45", 10], ["12:00", 12], ["13:59", 12], ["18:30", 18], ["09:00", 10]]) {
      assert.equal(svc.slotForTime(cfg, t), slot, t);
    }
  });

  test("two per slot; the third is refused, with who is in the way", async () => {
    const [a, b, c] = [addLead("A1"), addLead("B1"), addLead("C1")];
    await book(a, "2026-12-28", "10:00");
    await book(b, "2026-12-28", "10:30"); // 10:30 still fills the 10 AM slot
    await assert.rejects(book(c, "2026-12-28", "10:00"), (e) => e.code === "slot_full" && e.can_force !== false && e.conflicts.length === 2);
    await book(c, "2026-12-28", "12:00"); // another slot is unaffected
    assert.equal(svc.slotUsage(SHOP, "2026-12-28", 10).used, 2);
  });

  test("moving someone to 10:30 keeps their 10 AM slot and leaves one seat open", async () => {
    const [a, b] = [addLead("A2"), addLead("B2")];
    const { appointment } = await book(a, "2026-12-29", "10:00");
    await book(b, "2026-12-29", "12:00");
    const moved = await svc.reschedule(appointment.id, { startTime: "10:30" });
    assert.equal(moved.appointment.slot_hour, 10);
    assert.equal(moved.appointment.start_time, "10:30");
    const day = svc.availability(SHOP, "2026-12-29");
    const ten = day.slots.find((s) => s.hour === 10);
    assert.deepEqual([ten.booked, ten.remaining, ten.available], [1, 1, true]);
  });

  test("a staff override can put a time in a different slot", async () => {
    const a = addLead("A3");
    const { appointment } = await book(a, "2026-12-30", "11:30", { slotHour: 12 });
    assert.equal(appointment.slot_hour, 12);
    await rejects(book(addLead("B3"), "2026-12-30", "11:30", { slotHour: 11 }), "bad_slot");
  });

  test("concurrent bookings can't overfill a slot", async () => {
    const leads = [addLead("R1"), addLead("R2"), addLead("R3"), addLead("R4")];
    const results = await Promise.allSettled(leads.map((l) => book(l, "2027-01-04", "14:00")));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 2);
    assert.equal(results.filter((r) => r.reason?.code === "slot_full").length, 2);
  });

  test("force books over capacity (staff override)", async () => {
    for (const n of ["F1", "F2"]) await book(addLead(n), "2027-01-05", "16:00");
    const r = await book(addLead("F3"), "2027-01-05", "16:00", { force: true });
    assert.equal(r.appointment.status, "scheduled");
    assert.equal(svc.slotUsage(SHOP, "2027-01-05", 16).used, 3);
  });

  test("bad input is rejected without touching the schedule", async () => {
    const l = addLead("Bad");
    await rejects(book(l, "2026-02-31", "10:00"), "bad_time");
    await rejects(book(l, "2027-01-06", "25:00"), "bad_time");
    await rejects(book(l, "2020-01-06", "10:00"), "past");
    await rejects(svc.book({ shopId: SHOP, date: "2027-01-06", startTime: "10:00" }), "no_customer");
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM appointments WHERE lead_id = ?`).get(l).n, 0);
  });
});

describe("availability (what the AI and booking page may offer)", () => {
  test("cancelled and no-show free the slot; completed and blocks use it", async () => {
    const d = "2027-01-11";
    const [a, b] = [addLead("V1"), addLead("V2")];
    const A = (await book(a, d, "10:00")).appointment;
    const B = (await book(b, d, "10:00")).appointment;
    const open = () => svc.availability(SHOP, d).slots.find((s) => s.hour === 10).available;
    assert.equal(open(), false);
    await svc.cancel(A.id);
    assert.equal(open(), true);
    svc.noShow(B.id);
    assert.equal(svc.availability(SHOP, d).slots.find((s) => s.hour === 10).remaining, 2);
    svc.reopen(B.id);
    svc.complete(B.id, { amountCents: 29900 });
    assert.equal(svc.availability(SHOP, d).slots.find((s) => s.hour === 10).remaining, 1);
    const blk = svc.block(SHOP, d, 12);
    assert.equal(svc.availability(SHOP, d).slots.find((s) => s.hour === 12).available, false);
    assert.equal(svc.block(SHOP, d, 12).id, blk.id); // blocking twice is harmless
    await svc.cancel(blk.id);
    assert.equal(svc.availability(SHOP, d).slots.find((s) => s.hour === 12).available, true);
  });

  test("a slot that's starting too soon (or has started) isn't offered", () => {
    setClock("2026-12-21T16:30:00Z"); // 10:30 AM Central
    const today = svc.availability(SHOP, "2026-12-21").slots;
    assert.deepEqual(today.map((s) => [s.hour, s.available]), [[10, false], [12, true], [14, true], [16, true], [18, true]]);
    setClock("2026-12-21T17:30:00Z"); // 11:30 → noon is 30 min away, inside the 60-minute notice window
    assert.equal(svc.availability(SHOP, "2026-12-21").slots.find((s) => s.hour === 12).available, false);
  });
});

describe("one customer, one upcoming appointment", () => {
  test("booking again moves the existing appointment instead of double-booking", async () => {
    const l = addLead("Mover");
    const first = (await book(l, "2027-01-12", "10:00")).appointment;
    const second = await book(l, "2027-01-13", "14:00");
    assert.equal(second.rescheduled, true);
    assert.equal(second.appointment.id, first.id);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM appointments WHERE lead_id = ? AND status != 'cancelled'`).get(l).n, 1);
    assert.equal(lead(l).booked_at, "2027-01-13 14:00");
  });

  test("the same request twice changes nothing", async () => {
    const l = addLead("Twice");
    await book(l, "2027-01-14", "10:00");
    const before = texts(1).length;
    const again = await book(l, "2027-01-14", "10:00");
    assert.equal(again.unchanged, true);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM appointments WHERE lead_id = ?`).get(l).n, 1);
    assert.ok(before >= 0);
  });

  test("additional: true is a genuine second booking (e.g. a second car)", async () => {
    const l = addLead("TwoCars");
    await book(l, "2027-01-15", "10:00");
    await book(l, "2027-01-15", "12:00", { additional: true });
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM appointments WHERE lead_id = ? AND status = 'scheduled'`).get(l).n, 2);
  });

  test("the customer's own record follows their appointments", async () => {
    const paid = addLead("Paid", { paid: 1 });
    const unpaid = addLead("Unpaid");
    const optedOut = addLead("Stopped", { status: "opted_out" });
    await book(paid, "2027-01-18", "10:00");
    await book(unpaid, "2027-01-18", "12:00");
    await book(optedOut, "2027-01-18", "14:00");
    assert.deepEqual([lead(paid).call_status, lead(unpaid).call_status, lead(optedOut).call_status], ["confirmed", "booked", "opted_out"]);
    const a = db.prepare(`SELECT id FROM appointments WHERE lead_id = ?`).get(unpaid).id;
    await svc.cancel(a);
    assert.deepEqual([lead(unpaid).call_status, lead(unpaid).booked_at], ["pending", null]);
    assert.deepEqual(hookLog.at(-1), ["cancelled", unpaid]);
  });

  test("a new customer typed in by staff is created once", async () => {
    const r1 = await svc.book({ shopId: SHOP, customer: { name: "Walk In", phone: "(713) 555-9001" }, date: "2027-01-19", startTime: "10:00", vehicle: "Honda Civic" });
    assert.equal(lead(r1.appointment.lead_id).lead_phone, "+17135559001");
    const r2 = await svc.book({ shopId: SHOP, customer: { name: "Walk In", phone: "713-555-9001" }, date: "2027-01-19", startTime: "12:00" });
    assert.equal(r2.appointment.lead_id, r1.appointment.lead_id);
    await rejects(svc.book({ shopId: SHOP, customer: { name: "No Phone", phone: "123" }, date: "2027-01-19", startTime: "14:00" }), "no_customer");
  });
});

describe("rescheduling", () => {
  test("a full slot is refused unless forced; the old time stays put", async () => {
    const d = "2027-01-20";
    for (const n of ["S1", "S2"]) await book(addLead(n), d, "12:00");
    const m = (await book(addLead("Mover2"), d, "10:00")).appointment;
    await rejects(svc.reschedule(m.id, { startTime: "12:00" }), "slot_full");
    assert.equal(svc.get(m.id).start_time, "10:00");
    assert.equal((await svc.reschedule(m.id, { startTime: "12:00", force: true })).appointment.slot_hour, 12);
  });

  test("only active appointments can move; blocks can't be moved", async () => {
    const a = (await book(addLead("Gone"), "2027-01-21", "10:00")).appointment;
    await svc.cancel(a.id);
    await rejects(svc.reschedule(a.id, { startTime: "12:00" }), "not_active");
    await rejects(svc.reschedule(svc.block(SHOP, "2027-01-21", 16).id, { startTime: "12:00" }), "blocked_edit");
    await rejects(svc.reschedule(99999, { startTime: "12:00" }), "not_found");
  });

  test("notify texts the new time; no notify stays silent", async () => {
    const l = addLead("Notified");
    const a = (await book(l, "2027-01-22", "10:00")).appointment;
    await svc.reschedule(a.id, { date: "2027-01-23", notify: "none" });
    assert.equal(sent.length, 0);
    const r = await svc.reschedule(a.id, { startTime: "14:00", notify: "text" });
    assert.equal(r.notice.status, "sent");
    assert.match(sent.at(-1).body, /moved to Sat, Jan 23 at 2 PM/);
    assert.equal(sent.at(-1).to, lead(l).lead_phone);
  });
});

describe("reminder ladder", () => {
  const ladder = schedulingFor(SHOP).reminders;
  const plan = (hoursAhead) => planReminders({ startsAtMs: T0.getTime() + hoursAhead * 3_600_000, nowMs: T0.getTime(), ladder }).map((p) => p.kind);

  test("how many reminders depends on how far out it's booked", () => {
    assert.deepEqual(plan(14 * 24), ["7d", "3d", "24h", "2h"]);
    assert.deepEqual(plan(5 * 24), ["3d", "24h", "2h"]);
    assert.deepEqual(plan(2 * 24), ["24h", "2h"]);
    assert.deepEqual(plan(30), ["2h"]);        // 24h reminder would be only 6h after booking
    assert.deepEqual(plan(36), ["24h", "2h"]);
    assert.deepEqual(plan(19), ["2h"]);        // booked "for tomorrow morning"
    assert.deepEqual(plan(7), ["2h"]);         // same day, a real gap
    assert.deepEqual(plan(3), []);             // same day, imminent: the confirmation is enough
    assert.deepEqual(plan(-1), []);
  });

  test("recently sent reminders aren't repeated", () => {
    const startsAtMs = T0.getTime() + 5 * 24 * 3_600_000;
    const p = planReminders({ startsAtMs, nowMs: T0.getTime(), ladder, recentlySentMs: { "3d": T0.getTime() - 3_600_000 } });
    assert.deepEqual(p.map((x) => x.kind), ["24h", "2h"]);
  });

  test("booking creates the ladder at the right times; moving replaces it", async () => {
    const l = addLead("Ladder");
    const a = (await book(l, "2027-01-04", "10:00")).appointment; // 14 days after T0 → full ladder
    const rows = texts(a.id);
    assert.deepEqual(rows.map((r) => r.kind), ["7d", "3d", "24h", "2h"]);
    assert.equal(rows[0].send_at, "2026-12-28T16:00:00.000Z"); // 10:00 Central a week before
    assert.equal(rows[3].send_at, "2027-01-04T14:00:00.000Z"); // 8:00 Central, 2h before
    await svc.reschedule(a.id, { date: "2027-01-06" });
    const after = db.prepare(`SELECT kind, status FROM appointment_reminders WHERE appointment_id = ? ORDER BY id`).all(a.id);
    assert.equal(after.filter((r) => r.status === "pending").length, 4);
    assert.equal(after.filter((r) => r.status === "cancelled").length, 4);
  });

  test("cancelling, completing and no-shows cancel everything still pending", async () => {
    for (const end of ["cancel", "complete", "noShow"]) {
      const a = (await book(addLead(`End-${end}`), "2027-02-01", end === "cancel" ? "10:00" : end === "complete" ? "12:00" : "14:00")).appointment;
      assert.ok(texts(a.id).some((r) => r.status === "pending"));
      if (end === "cancel") await svc.cancel(a.id); else svc[end](a.id);
      assert.equal(texts(a.id).filter((r) => r.status === "pending").length, 0, end);
    }
  });
});

describe("sending texts", () => {
  test("confirmation reads well and is logged on the conversation", async () => {
    const l = addLead("Dana Reyes", { vehicle: "Tesla Model Y" });
    const r = await book(l, "2027-02-02", "10:30", { notify: "confirmation" });
    assert.equal(r.notice.status, "sent");
    assert.equal(sent.length, 1);
    assert.match(sent[0].body, /^Hi Dana, you're booked at Pure Vision Tints for Tue, Feb 2 at 10:30 AM\. We're at 4108 Dawn Street, Houston, TX 77025/);
    const logged = db.prepare(`SELECT body FROM sms_messages WHERE lead_id = ? AND direction = 'outbound'`).all(l);
    assert.equal(logged.length, 1);
  });

  test("no text when not asked to (the AI / deposit text already covered it)", async () => {
    await book(addLead("Quiet"), "2027-02-03", "10:00", { notify: "none" });
    assert.equal(sent.length, 0);
  });

  test("cancelling can text the customer", async () => {
    const a = (await book(addLead("Cancelled Carl"), "2027-02-04", "10:00")).appointment;
    const r = await svc.cancel(a.id, { notify: "text" });
    assert.equal(r.notice.status, "sent");
    assert.match(sent.at(-1).body, /has been cancelled/);
  });

  test("due reminders go out once, in order, then never again", async () => {
    const l = addLead("Due");
    const a = (await book(l, "2027-02-08", "10:00")).appointment; // 49 days out → 7d, 3d, 24h, 2h
    setClock("2027-02-01T16:05:00Z"); // 7d reminder time + 5 min
    assert.deepEqual((await runFor(a.id)).map((r) => r.status), ["sent"]);
    const mine = sent.filter((m) => m.to === lead(l).lead_phone);
    assert.equal(mine.length, 1);
    assert.match(mine[0].body, /a week away/);
    assert.equal((await runFor(a.id)).length, 0);
    assert.equal(sent.filter((m) => m.to === lead(l).lead_phone).length, 1);
    assert.equal(texts(a.id).find((r) => r.kind === "7d").status, "sent");
  });

  test("a failed send retries in 5 minutes, then gives up after three tries", async () => {
    const l = addLead("Flaky");
    const a = (await book(l, "2027-02-09", "10:00")).appointment;
    setClock("2027-02-02T16:01:00Z");
    smsOk = false;
    assert.equal((await runFor(a.id))[0].status, "retry");
    setClock("2027-02-02T16:07:00Z");
    assert.equal((await runFor(a.id))[0].status, "retry");
    setClock("2027-02-02T16:13:00Z");
    assert.equal((await runFor(a.id))[0].status, "failed");
    assert.equal(texts(a.id).find((r) => r.kind === "7d").status, "failed");
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM sms_messages WHERE lead_id = ?`).get(l).n, 0); // nothing logged for texts that didn't go
  });

  test("an opted-out customer is never texted", async () => {
    const l = addLead("Stop Sam", { status: "opted_out" });
    const a = (await book(l, "2027-02-10", "10:00", { notify: "confirmation" })).appointment;
    assert.equal(sent.length, 0);
    setClock("2027-02-03T16:01:00Z");
    await svc.processDue();
    assert.equal(sent.length, 0);
    assert.ok(texts(a.id).every((r) => r.status !== "sent"));
  });

  test("texts wait for 8 AM instead of going out at night", async () => {
    setClock("2027-02-04T04:30:00Z"); // 10:30 PM the night before (Central)
    const l = addLead("Night Owl");
    const r = await book(l, "2027-02-10", "12:00", { notify: "confirmation" });
    assert.equal(r.notice.status, "deferred");
    assert.equal(sent.length, 0);
    setClock("2027-02-04T14:05:00Z"); // 8:05 AM Central
    const out = await runFor(r.appointment.id);
    assert.equal(out[0].status, "sent");
    assert.match(sent.find((m) => m.to === lead(l).lead_phone).body, /you're booked/);
  });

  test("a reminder that's far too late is skipped, not sent as stale news", async () => {
    const a = (await book(addLead("Late"), "2027-02-15", "10:00")).appointment;
    setClock("2027-02-12T16:00:00Z"); // 3d reminder was due at 2027-02-12T16:00Z; 7d one a long time ago
    const out = await runFor(a.id);
    const byKind = Object.fromEntries(texts(a.id).map((r) => [r.kind, r.status]));
    assert.equal(byKind["7d"], "skipped");
    assert.equal(byKind["3d"], "sent");
    assert.equal(out.filter((r) => r.status === "sent").length, 1);
  });

  test("a reminder for something that was cancelled never goes out", async () => {
    const a = (await book(addLead("Ghost"), "2027-02-16", "10:00")).appointment;
    db.prepare(`UPDATE appointments SET status = 'cancelled' WHERE id = ?`).run(a.id); // cancelled behind the worker's back
    setClock("2027-02-09T16:05:00Z");
    await svc.processDue();
    assert.equal(sent.length, 0);
  });
});

describe("reply C to confirm", () => {
  async function remindedLead() {
    const l = addLead("Confirmer");
    const a = (await book(l, "2027-02-23", "10:00")).appointment;
    setClock("2027-02-22T16:05:00Z"); // 24h reminder time
    await svc.processDue();
    return { l, a };
  }

  test("'C' after the 24h reminder confirms and thanks them", async () => {
    const { l, a } = await remindedLead();
    const handled = await svc.handleConfirmReply(lead(l), "C");
    assert.equal(handled, true);
    assert.equal(svc.get(a.id).status, "confirmed");
    assert.match(sent.at(-1).body, /you're confirmed for Tue, Feb 23 at 10 AM/);
    // saying "yes" again doesn't re-trigger: our last message is no longer the reminder
    assert.equal(await svc.handleConfirmReply(lead(l), "yes"), false);
  });

  test("a 'yes' that isn't answering a reminder is left to the AI", async () => {
    const l = addLead("Chatty");
    await book(l, "2027-02-24", "10:00");
    assert.equal(await svc.handleConfirmReply(lead(l), "yes"), false);
    const { l: l2 } = await remindedLead();
    db.prepare(`INSERT INTO sms_messages (lead_id, direction, body) VALUES (?, 'outbound', 'Anything else?')`).run(l2);
    assert.equal(await svc.handleConfirmReply(lead(l2), "yes"), false);
    assert.equal(await svc.handleConfirmReply(lead(l2), "can we do 2pm instead"), false);
  });
});

describe("finishing an appointment", () => {
  test("complete needs the amount for a referred customer, and updates the customer record", async () => {
    const rita = addLead("Referred Rita");
    const a = (await book(rita, "2027-03-01", "10:00")).appointment;
    assert.throws(() => svc.complete(a.id), (e) => e.code === "amount_required");
    assert.equal(svc.get(a.id).status, "scheduled");
    const r = svc.complete(a.id, { amountCents: 27900 });
    assert.equal(r.appointment.status, "completed");
    assert.equal(r.outcome.referral_counted, true);
    assert.deepEqual([lead(rita).call_status, lead(rita).final_paid_cents], ["completed", 27900]);
    assert.equal(texts(a.id).filter((x) => x.status === "pending").length, 0);
  });

  test("no-show and reopen are reversible; cancelled can't be completed", async () => {
    const a = (await book(addLead("Maybe"), "2027-03-02", "10:00")).appointment;
    assert.equal(svc.noShow(a.id).status, "no_show");
    assert.equal(svc.reopen(a.id).status, "scheduled");
    await svc.cancel(a.id);
    assert.throws(() => svc.complete(a.id), (e) => e.code === "not_active");
  });

  test("history records what happened", async () => {
    const a = (await book(addLead("Hist"), "2027-03-03", "10:00")).appointment;
    await svc.reschedule(a.id, { startTime: "10:30" });
    svc.confirm(a.id);
    assert.deepEqual(svc.history(a.id).map((e) => e.type), ["created", "rescheduled", "confirmed"]);
  });
});

describe("Google Calendar mirror", () => {
  test("every change is mirrored; cancelling removes the event", async () => {
    const a = (await book(addLead("Mirror"), "2027-03-04", "10:00")).appointment;
    await svc.idle();
    assert.equal(svc.get(a.id).gcal_event_id, `evt${a.id}`);
    assert.equal(svc.get(a.id).gcal_dirty, 0);
    await svc.reschedule(a.id, { startTime: "10:30" });
    await svc.cancel(a.id);
    await svc.idle();
    assert.ok(calls.sync.includes(a.id));
    assert.ok(calls.remove.includes(a.id));
  });

  test("Google being down never fails a booking, and the sync catches up later", async () => {
    mirrorFails = true;
    const r = await book(addLead("Offline"), "2027-03-05", "10:00");
    await svc.idle();
    assert.equal(r.appointment.status, "scheduled");
    assert.equal(svc.get(r.appointment.id).gcal_dirty, 1);
    assert.match(svc.get(r.appointment.id).gcal_error, /google down/);
    mirrorFails = false;
    await svc.retryMirrors();
    await svc.idle();
    assert.deepEqual([svc.get(r.appointment.id).gcal_dirty, svc.get(r.appointment.id).gcal_error], [0, null]);
  });
});

describe("importing what's already on the calendar", () => {
  test("is idempotent, maps old Hockley-era times onto slots, and doesn't remind about the past", () => {
    const item = (id, date, startTime, extra = {}) => ({ gcalEventId: id, name: `Imp ${id}`, phone: "+17135558000", date, startTime, ...extra });
    const items = [
      item("g1", "2027-03-10", "09:00"), item("g2", "2027-03-10", "11:00"), item("g3", "2027-03-10", "17:00"),
      item("g4", "2026-12-01", "10:00"),                    // in the past
      item("g5", "2027-03-11", "10:00", { isBlock: true }),
      item("g6", "2027-03-31", "bad"),
    ];
    assert.deepEqual(svc.importExternal(SHOP, items), { created: 5, skipped: 1 });
    assert.deepEqual(svc.importExternal(SHOP, items), { created: 0, skipped: 6 });
    const by = (id) => db.prepare(`SELECT * FROM appointments WHERE gcal_event_id = ?`).get(id);
    assert.deepEqual([by("g1").slot_hour, by("g2").slot_hour, by("g3").slot_hour], [10, 10, 16]);
    assert.equal(by("g4").status, "completed");
    assert.equal(by("g5").kind, "block");
    assert.equal(texts(by("g4").id).length, 0);
    assert.ok(texts(by("g1").id).length > 0);
    assert.ok(!texts(by("g1").id).some((r) => r.kind === "confirmation"));
  });
});

describe("DST and wording", () => {
  test("wall-clock times convert correctly in winter and summer", () => {
    assert.equal(zonedDateTime("2027-01-15", "10:00", "America/Chicago").toISOString(), "2027-01-15T16:00:00.000Z"); // CST
    assert.equal(zonedDateTime("2027-07-15", "10:00", "America/Chicago").toISOString(), "2027-07-15T15:00:00.000Z"); // CDT
    assert.equal(zonedDateTime("2027-03-14", "10:30", "America/Chicago").toISOString(), "2027-03-14T15:30:00.000Z"); // day DST begins
  });

  test("24h reminder says 'tomorrow'; 2h says 'today'; a shop can override the wording", () => {
    const cfg = schedulingFor(SHOP);
    const appt = { customer_name: "pat", date: "2027-03-02", start_time: "14:00", vehicle: "Tesla Model 3" };
    assert.match(renderMessage("24h", appt, cfg, "2027-03-01"), /^Hi Pat, reminder from Pure Vision Tints: your appointment is tomorrow at 2 PM at 4108 Dawn Street.*Reply C to confirm/);
    assert.match(renderMessage("2h", appt, cfg, "2027-03-02"), /we're all set for your Tesla Model 3 at 2 PM today at 4108/);
    assert.equal(renderMessage("24h", appt, { ...cfg, messages: { "24h": (c) => `custom ${c.first}` } }, "2027-03-01"), "custom Pat");
  });
});
