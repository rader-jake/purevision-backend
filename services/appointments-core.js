// The scheduling engine. Appointments live in our own table (the source of truth); Google Calendar is
// a mirror. Everything that books, moves, cancels or texts about an appointment goes through here, so
// the AI, the booking page, the dashboard and Square can't disagree about the schedule.
//
// Nothing here is specific to one business: rules come from config/scheduling.js (slots, capacity,
// duration, reminder ladder, wording). Dependencies (database, clock, SMS sender, calendar mirror) are
// injected, which keeps the engine testable without Twilio or Google.
import { failureReason } from "./sms-delivery-core.js";
import { schedulingFor } from "../config/scheduling.js";
import { planReminders } from "./reminder-policy.js";
import { renderMessage, REMINDER_KINDS, NOTICE_KINDS, POST_JOB_KINDS } from "./appointment-messages.js";
import { zonedDateTime, zonedParts, zonedToDate, addDaysStr, isRealDate, TIME_RE, minutesOf } from "./tz.js";

export class SchedulingError extends Error {
  constructor(code, message, extra = {}) {
    super(message || code);
    this.code = code;
    Object.assign(this, extra);
  }
}

export const ACTIVE = ["scheduled", "confirmed"];            // can still happen
const OCCUPYING = ["scheduled", "confirmed", "completed"];   // use up room in a slot

const digitsOf = (p) => String(p ?? "").replace(/\D/g, "");
export function toE164(raw) {
  const d = digitsOf(raw);
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith("1")) return `+${d}`;
  return null;
}
const last10 = (p) => digitsOf(p).slice(-10);
const iso = (ms) => new Date(ms).toISOString();

const MIN = 60_000;
const HOUR = 60 * MIN;

export function createAppointmentService({ db, now = () => new Date(), sendSMS, mirror = null, hooks = {} }) {
  const nowMs = () => now().getTime();

  // ── small helpers ─────────────────────────────────────────────────────────
  const load = (id) => db.prepare(`SELECT * FROM appointments WHERE id = ?`).get(id) ?? null;
  const leadRow = (id) => (id ? db.prepare(`SELECT * FROM leads WHERE id = ?`).get(id) ?? null : null);

  function shape(row) {
    if (!row) return null;
    const cfg = schedulingFor(row.shop_id);
    const startMs = Date.parse(row.starts_at);
    return {
      ...row,
      ends_at: iso(startMs + row.duration_min * MIN),
      slot_label: cfg.slots.find((s) => s.hour === row.slot_hour)?.label ?? null,
      is_block: row.kind === "block",
    };
  }

  function logEvent(appt, type, detail = null) {
    db.prepare(`INSERT INTO appointment_events (appointment_id, shop_id, type, detail) VALUES (?, ?, ?, ?)`)
      .run(appt.id, appt.shop_id, type, detail ? JSON.stringify(detail) : null);
  }

  /** The slot an off-slot time counts against: the latest slot at or before it (10:30 → 10 AM). */
  function slotForTime(cfg, hhmm) {
    const slots = [...cfg.slots].sort((a, b) => a.hour - b.hour);
    if (!slots.length) throw new SchedulingError("bad_slot", "This shop has no appointment slots configured.");
    const mins = minutesOf(hhmm);
    let pick = slots[0];
    for (const s of slots) if (s.hour * 60 <= mins) pick = s;
    return pick.hour;
  }

  function validateWhen(cfg, date, startTime, { allowPast = false } = {}) {
    if (!isRealDate(date) || !TIME_RE.test(startTime || "")) {
      throw new SchedulingError("bad_time", "Enter a valid date and time.");
    }
    const startsAt = zonedDateTime(date, startTime, cfg.timezone);
    if (!allowPast && startsAt.getTime() < nowMs() - HOUR) {
      throw new SchedulingError("past", "That time has already passed.");
    }
    return startsAt;
  }

  function pickSlot(cfg, startTime, slotHour) {
    if (slotHour === undefined || slotHour === null || slotHour === "") return slotForTime(cfg, startTime);
    const h = Number(slotHour);
    if (!cfg.slots.some((s) => s.hour === h)) throw new SchedulingError("bad_slot", "That isn't one of the shop's time slots.");
    return h;
  }

  /** What's already using this slot. A block uses all of it. */
  function slotUsage(shopId, date, slotHour, excludeId = null) {
    const cap = schedulingFor(shopId).capacityPerSlot;
    const rows = db.prepare(`
      SELECT id, kind, customer_name, start_time FROM appointments
      WHERE shop_id = ? AND date = ? AND slot_hour = ? AND status IN (${OCCUPYING.map(() => "?").join(",")}) AND id != ?
    `).all(shopId, date, slotHour, ...OCCUPYING, excludeId ?? -1);
    const used = rows.reduce((n, r) => n + (r.kind === "block" ? cap : 1), 0);
    return { used, capacity: cap, rows };
  }

  function assertRoom(shopId, date, slotHour, excludeId) {
    const u = slotUsage(shopId, date, slotHour, excludeId);
    if (u.used >= u.capacity) {
      const cfg = schedulingFor(shopId);
      const label = cfg.slots.find((s) => s.hour === slotHour)?.label ?? `${slotHour}:00`;
      throw new SchedulingError("slot_full", `The ${label} slot on ${date} is full (${Math.min(u.used, u.capacity)} of ${u.capacity}).`, {
        conflicts: u.rows.map((r) => ({ id: r.id, name: r.kind === "block" ? "Blocked" : r.customer_name })),
      });
    }
  }

  // ── availability (what the AI and the booking page are allowed to offer) ──
  function availability(shopId, date, { at = nowMs() } = {}) {
    const cfg = schedulingFor(shopId);
    if (!isRealDate(date)) return { date, slots: [] };
    const slots = cfg.slots.map((s) => {
      const startMs = zonedToDate(date, s.hour, cfg.timezone).getTime();
      const u = slotUsage(shopId, date, s.hour);
      const tooSoon = startMs - at < cfg.minNoticeMinutes * MIN;
      const remaining = Math.max(0, u.capacity - u.used);
      return {
        label: s.label, hour: s.hour, capacity: u.capacity, booked: Math.min(u.used, u.capacity), remaining,
        available: remaining > 0 && !tooSoon,
      };
    });
    return { date, slots };
  }

  // ── customers ─────────────────────────────────────────────────────────────
  function findLeadByPhone(shopId, phone) {
    const k = last10(phone);
    if (k.length !== 10) return null;
    return db.prepare(`
      SELECT * FROM leads
      WHERE shop_id = ? AND substr(replace(replace(replace(replace(replace(lead_phone, '+', ''), '-', ''), ' ', ''), '(', ''), ')', ''), -10) = ?
      ORDER BY created_at DESC, id DESC LIMIT 1
    `).get(shopId, k) ?? null;
  }

  function resolveLead(shopId, { leadId, customer, vehicle, service }) {
    if (leadId) {
      const lead = db.prepare(`SELECT * FROM leads WHERE id = ? AND shop_id = ?`).get(leadId, shopId);
      if (!lead) throw new SchedulingError("not_found", "Customer not found.");
      return lead;
    }
    if (customer) {
      const name = String(customer.name || "").trim();
      const phone = toE164(customer.phone);
      if (!name) throw new SchedulingError("no_customer", "Customer name is required.");
      if (!phone) throw new SchedulingError("no_customer", "Enter a valid 10-digit phone number.");
      const existing = findLeadByPhone(shopId, phone);
      if (existing) return existing;
      const info = db.prepare(`INSERT INTO leads (shop_id, lead_name, lead_phone, lead_vehicle, lead_special) VALUES (?, ?, ?, ?, ?)`)
        .run(shopId, name, phone, vehicle || customer.vehicle || "your vehicle", service || "Walk-in");
      return leadRow(info.lastInsertRowid);
    }
    return null;
  }

  /** Keeps the lead's own fields (booked_at, status) matching its appointments. */
  function syncLead(leadId) {
    const lead = leadRow(leadId);
    if (!lead) return;
    const next = db.prepare(`
      SELECT date, start_time FROM appointments
      WHERE lead_id = ? AND kind = 'appointment' AND status IN ('scheduled', 'confirmed') AND starts_at >= ?
      ORDER BY starts_at LIMIT 1
    `).get(leadId, iso(nowMs() - 3 * HOUR));
    if (next) {
      const bookedAt = `${next.date} ${next.start_time}`;
      const keep = ["opted_out", "claimed", "confirmed"].includes(lead.call_status);
      const status = keep ? lead.call_status : lead.deposit_paid === 1 ? "confirmed" : "booked";
      db.prepare(`UPDATE leads SET booked_at = ?, call_status = ? WHERE id = ?`).run(bookedAt, status, leadId);
      db.prepare(`UPDATE scheduled_jobs SET status = 'cancelled' WHERE lead_id = ? AND status = 'pending'`).run(leadId);
    } else if (["booked", "confirmed"].includes(lead.call_status)) {
      db.prepare(`UPDATE leads SET booked_at = NULL, call_status = 'pending' WHERE id = ?`).run(leadId);
    } else {
      db.prepare(`UPDATE leads SET booked_at = NULL WHERE id = ?`).run(leadId);
    }
  }

  function upcomingFor(leadId) {
    return db.prepare(`
      SELECT * FROM appointments
      WHERE lead_id = ? AND kind = 'appointment' AND status IN ('scheduled', 'confirmed') AND starts_at >= ?
      ORDER BY starts_at LIMIT 1
    `).get(leadId, iso(nowMs() - 3 * HOUR)) ?? null;
  }

  // ── calendar mirror (best effort, never blocks or fails a booking) ────────
  const mirrorChains = new Map();
  async function doMirror(id) {
    if (!mirror) return;
    const row = load(id);
    if (!row) return;
    try {
      if (row.status === "cancelled") {
        if (row.gcal_event_id) await mirror.remove(row);
        db.prepare(`UPDATE appointments SET gcal_dirty = 0, gcal_error = NULL WHERE id = ?`).run(id);
      } else {
        const { eventId } = await mirror.sync(row);
        db.prepare(`UPDATE appointments SET gcal_event_id = ?, gcal_dirty = 0, gcal_error = NULL WHERE id = ?`).run(eventId ?? row.gcal_event_id, id);
      }
    } catch (e) {
      db.prepare(`UPDATE appointments SET gcal_dirty = 1, gcal_error = ? WHERE id = ?`).run(String(e.message || e).slice(0, 300), id);
      console.error(`[Appointments] Calendar sync failed for #${id} (will retry):`, e.message);
    }
  }
  function queueMirror(id) {
    if (!mirror) return;
    const prev = mirrorChains.get(id) ?? Promise.resolve();
    const next = prev.then(() => doMirror(id)).finally(() => { if (mirrorChains.get(id) === next) mirrorChains.delete(id); });
    mirrorChains.set(id, next);
    return next;
  }
  /** Resolves when all calendar syncs queued so far have finished (used by tests and shutdown). */
  async function idle() {
    while (mirrorChains.size) await Promise.allSettled([...mirrorChains.values()]);
  }
  function markDirty(id) {
    db.prepare(`UPDATE appointments SET gcal_dirty = 1 WHERE id = ?`).run(id);
    queueMirror(id);
  }
  async function retryMirrors() {
    const rows = db.prepare(`SELECT id FROM appointments WHERE gcal_dirty = 1 AND starts_at >= ? LIMIT 25`).all(iso(nowMs() - 24 * HOUR));
    for (const r of rows) await queueMirror(r.id);
  }

  // ── texts: planning ───────────────────────────────────────────────────────
  function cancelPendingTexts(appointmentId, kinds = null) {
    const where = kinds ? `AND kind IN (${kinds.map(() => "?").join(",")})` : "";
    db.prepare(`UPDATE appointment_reminders SET status = 'cancelled', note = 'superseded' WHERE appointment_id = ? AND status = 'pending' ${where}`)
      .run(appointmentId, ...(kinds ?? []));
  }

  /** (Re)builds the reminder ladder for an appointment from "now". Safe to call after any change. */
  function syncReminders(id) {
    const appt = load(id);
    if (!appt) return [];
    cancelPendingTexts(id, REMINDER_KINDS);
    if (appt.kind !== "appointment" || !ACTIVE.includes(appt.status)) return [];
    const cfg = schedulingFor(appt.shop_id);
    const recent = {};
    for (const r of db.prepare(`SELECT kind, sent_at FROM appointment_reminders WHERE appointment_id = ? AND status = 'sent'`).all(id)) {
      recent[r.kind] = Math.max(recent[r.kind] ?? 0, Date.parse(r.sent_at));
    }
    const plan = planReminders({ startsAtMs: Date.parse(appt.starts_at), nowMs: nowMs(), ladder: cfg.reminders, recentlySentMs: recent });
    const ins = db.prepare(`INSERT INTO appointment_reminders (appointment_id, shop_id, lead_id, kind, send_at) VALUES (?, ?, ?, ?, ?)`);
    for (const p of plan) ins.run(id, appt.shop_id, appt.lead_id, p.kind, iso(p.sendAtMs));
    return plan;
  }

  function nextSendable(ms, cfg) {
    const { startHour, endHour } = cfg.sendWindow;
    const p = zonedParts(new Date(ms), cfg.timezone);
    if (p.hh >= startHour && p.hh < endHour) return ms;
    const day = p.hh < startHour ? p.date : addDaysStr(p.date, 1);
    return zonedToDate(day, startHour, cfg.timezone).getTime();
  }

  // ── texts: sending ────────────────────────────────────────────────────────
  async function deliver(rowId) {
    const claimed = db.prepare(`UPDATE appointment_reminders SET status = 'sending', claimed_at = ? WHERE id = ? AND status = 'pending'`).run(iso(nowMs()), rowId).changes;
    if (!claimed) return { status: "busy" };
    const row = db.prepare(`SELECT * FROM appointment_reminders WHERE id = ?`).get(rowId);
    const finish = (status, note = null, extra = {}) => {
      db.prepare(`UPDATE appointment_reminders SET status = ?, note = ?, body = COALESCE(?, body), sms_message_id = COALESCE(?, sms_message_id), sent_at = COALESCE(?, sent_at) WHERE id = ?`)
        .run(status, note, extra.body ?? null, extra.smsId ?? null, extra.sentAt ?? null, rowId);
      return { status, note };
    };

    try {
      const appt = load(row.appointment_id);
      if (!appt) return finish("cancelled", "appointment gone");
      const cfg = schedulingFor(appt.shop_id);
      const isNotice = NOTICE_KINDS.includes(row.kind);
      const isPostJob = POST_JOB_KINDS.includes(row.kind);
      const startMs = Date.parse(appt.starts_at);
      const t = nowMs();

      if (isPostJob) {
        if (appt.status !== "completed") return finish("cancelled", `appointment is ${appt.status}`);
      } else {
        if (row.kind !== "cancel" && !ACTIVE.includes(appt.status)) return finish("cancelled", `appointment is ${appt.status}`);
        if (startMs <= t) return finish("skipped", "appointment already started");
      }

      const lead = leadRow(appt.lead_id);
      const phone = lead?.lead_phone || appt.customer_phone;
      if (!phone) return finish("skipped", "no phone number");
      if (lead?.call_status === "opted_out") return finish("skipped", "customer opted out");

      if (t - Date.parse(row.send_at) > (isNotice || isPostJob ? 24 * HOUR : 6 * HOUR)) return finish("skipped", "too late to be useful");

      const okAt = nextSendable(t, cfg);
      if (okAt > t) {
        if (!isPostJob && okAt >= startMs) return finish("skipped", "outside texting hours");
        db.prepare(`UPDATE appointment_reminders SET status = 'pending', send_at = ? WHERE id = ?`).run(iso(okAt), rowId);
        return { status: "deferred", sendAt: iso(okAt) };
      }

      // (Review/referral texts are checked when queued, where staff can deliberately send one again.)
      const dupe = !isPostJob && db.prepare(`SELECT id FROM appointment_reminders WHERE appointment_id = ? AND kind = ? AND status = 'sent' AND sent_at > ? AND id != ?`)
        .get(appt.id, row.kind, iso(t - 2 * MIN), rowId);
      if (dupe) return finish("skipped", "duplicate");

      const body = isPostJob ? row.body : renderMessage(row.kind, appt, cfg, zonedParts(new Date(t), cfg.timezone).date);
      const result = await sendSMS(phone, body, appt.shop_id);
      if (result?.success === false) {
        const attempts = row.attempts + 1;
        const note = String(result.error || "send failed").slice(0, 200);
        if (attempts < 3) {
          db.prepare(`UPDATE appointment_reminders SET status = 'pending', attempts = ?, send_at = ?, note = ? WHERE id = ?`).run(attempts, iso(t + 5 * MIN), note, rowId);
          return { status: "retry", note };
        }
        db.prepare(`UPDATE appointment_reminders SET attempts = ? WHERE id = ?`).run(attempts, rowId);
        return finish("failed", note);
      }
      let smsId = null;
      if (lead) {
        smsId = Number(db.prepare(`INSERT INTO sms_messages (lead_id, direction, body) VALUES (?, 'outbound', ?)`).run(lead.id, body).lastInsertRowid);
      }
      if (result?.data?.sid) db.prepare(`UPDATE appointment_reminders SET sms_sid = ? WHERE id = ?`).run(result.data.sid, rowId);
      return finish("sent", null, { body, smsId, sentAt: iso(t) });
    } catch (e) {
      console.error(`[Appointments] Text #${rowId} failed:`, e.message);
      return finish("failed", String(e.message).slice(0, 200));
    }
  }

  /** Queues an immediate text (confirmation / reschedule / cancel) and tries to send it right away. */
  async function sendNotice(appointmentId, kind) {
    const appt = load(appointmentId);
    if (!appt || appt.kind !== "appointment") return { status: "skipped", note: "not an appointment" };
    cancelPendingTexts(appointmentId, ["confirmation", "reschedule"]); // only the latest change notice matters
    const info = db.prepare(`INSERT INTO appointment_reminders (appointment_id, shop_id, lead_id, kind, send_at) VALUES (?, ?, ?, ?, ?)`)
      .run(appointmentId, appt.shop_id, appt.lead_id, kind, iso(nowMs()));
    return deliver(Number(info.lastInsertRowid));
  }

  // ── texts: after the job ──────────────────────────────────────────────────
  /** The latest review/referral text to this customer (any of their visits), if one went or is going. */
  function lastFollowUp(appt, kind) {
    const row = db.prepare(`
      SELECT r.status, r.send_at, r.sent_at, d.status AS delivery_status
      FROM appointment_reminders r LEFT JOIN sms_deliveries d ON d.sid = r.sms_sid
      WHERE r.kind = ? AND r.status IN ('pending', 'sending', 'sent') AND (r.appointment_id = ? OR r.lead_id = ?)
      ORDER BY r.id DESC LIMIT 1
    `).get(kind, appt.id, appt.lead_id ?? -1);
    return row ? { status: row.status, at: row.sent_at ?? row.send_at, delivery_status: row.delivery_status } : null;
  }

  function followUpContext(appointmentId, kind) {
    if (!POST_JOB_KINDS.includes(kind)) throw new SchedulingError("bad_text", "Unknown kind of text.");
    const appointment = load(appointmentId);
    if (!appointment || appointment.kind !== "appointment") throw new SchedulingError("not_found", "Appointment not found.");
    if (appointment.status !== "completed") throw new SchedulingError("not_completed", "Mark the job completed first.");
    const lead = leadRow(appointment.lead_id);
    const phone = lead?.lead_phone || appointment.customer_phone;
    if (!phone) throw new SchedulingError("no_phone", "There's no phone number for this customer.");
    const t = nowMs();
    const okAt = nextSendable(t, schedulingFor(appointment.shop_id));
    return {
      appointment, lead, phone, optedOut: lead?.call_status === "opted_out",
      previous: lastFollowUp(appointment, kind), sendsAt: okAt > t ? iso(okAt) : null,
    };
  }

  /** Sends (or, outside texting hours, queues) a review or referral text with the wording staff approved. */
  async function queueFollowUp(appointmentId, kind, body, { again = false } = {}) {
    const { appointment, optedOut, previous } = followUpContext(appointmentId, kind);
    const text = String(body ?? "").trim();
    if (!text || text.length > 640) throw new SchedulingError("bad_text", "Write a message of up to 640 characters.");
    if (optedOut) throw new SchedulingError("opted_out", "This customer opted out of texts.");
    if (previous && !again) throw new SchedulingError("already_sent", "That text already went to this customer.");
    cancelPendingTexts(appointmentId, [kind]);
    const info = db.prepare(`INSERT INTO appointment_reminders (appointment_id, shop_id, lead_id, kind, send_at, body) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(appointmentId, appointment.shop_id, appointment.lead_id, kind, iso(nowMs()), text);
    return deliver(Number(info.lastInsertRowid));
  }

  let lastRunAt = null;
  /** When the worker last ran, so the Today page can say whether reminders are actually going out. */
  const workerLastRun = () => lastRunAt;

  /** Sends whatever is due. Called every minute by the worker. */
  async function processDue() {
    lastRunAt = iso(nowMs());
    // A crash mid-send leaves a row "sending"; put it back (the dedupe check stops a double send).
    db.prepare(`UPDATE appointment_reminders SET status = 'pending' WHERE status = 'sending' AND claimed_at < ?`).run(iso(nowMs() - 10 * MIN));
    const due = db.prepare(`SELECT id FROM appointment_reminders WHERE status = 'pending' AND send_at <= ? ORDER BY send_at LIMIT 25`).all(iso(nowMs()));
    const results = [];
    for (const r of due) results.push({ id: r.id, ...(await deliver(r.id)) });
    await retryMirrors();
    return results;
  }

  // ── booking ───────────────────────────────────────────────────────────────
  function insertAppointment(cfg, a) {
    const info = db.prepare(`
      INSERT INTO appointments (shop_id, kind, lead_id, customer_name, customer_phone, vehicle, service, price, notes,
                                date, start_time, slot_hour, duration_min, starts_at, status, source, gcal_dirty)
      VALUES (@shop_id, @kind, @lead_id, @customer_name, @customer_phone, @vehicle, @service, @price, @notes,
              @date, @start_time, @slot_hour, @duration_min, @starts_at, @status, @source, 1)
    `).run(a);
    return Number(info.lastInsertRowid);
  }

  const clean = (v) => (v === undefined || v === null ? undefined : String(v).trim());

  /**
   * Books an appointment. If the customer already has an upcoming one, that one is MOVED instead
   * (pass `additional: true` for a genuine second booking, e.g. a second car).
   * notify: "confirmation" texts them; "none" doesn't (the AI or the deposit text already did).
   */
  async function book(input) {
    const { shopId, date, startTime, notify = "none", source = "dashboard", force = false, additional = false, allowPast = false } = input;
    const cfg = schedulingFor(shopId);
    const startsAt = validateWhen(cfg, date, startTime, { allowPast });
    const slotHour = pickSlot(cfg, startTime, input.slotHour);

    let existingMoved = null;
    const id = db.transaction(() => {
      const lead = resolveLead(shopId, input);
      const snapshotName = String(lead?.lead_name || input.customer?.name || input.customerName || "").trim();
      const snapshotPhone = lead?.lead_phone || toE164(input.customer?.phone || input.customerPhone) || input.customerPhone || null;
      if (!lead && !snapshotName && !snapshotPhone) throw new SchedulingError("no_customer", "Who is this appointment for?");

      const vehicle = clean(input.vehicle) || (lead?.lead_vehicle && lead.lead_vehicle !== "your vehicle" ? lead.lead_vehicle : "");
      const service = clean(input.service) ?? lead?.lead_special ?? "";

      if (lead && !additional) {
        const existing = upcomingFor(lead.id);
        if (existing) {
          // Same booking asked for twice (e.g. a retried request): nothing to do.
          if (existing.date === date && existing.start_time === startTime && existing.slot_hour === slotHour) {
            existingMoved = { appt: existing, unchanged: true };
            return existing.id;
          }
          if (existing.date !== date || existing.slot_hour !== slotHour) {
            if (!force) assertRoom(shopId, date, slotHour, existing.id);
          }
          db.prepare(`
            UPDATE appointments SET date = ?, start_time = ?, slot_hour = ?, starts_at = ?, updated_at = datetime('now'),
              vehicle = COALESCE(NULLIF(?, ''), vehicle), service = COALESCE(NULLIF(?, ''), service),
              price = COALESCE(NULLIF(?, ''), price), notes = COALESCE(NULLIF(?, ''), notes)
            WHERE id = ?
          `).run(date, startTime, slotHour, iso(startsAt.getTime()), vehicle, service, clean(input.price) ?? "", clean(input.notes) ?? "", existing.id);
          logEvent(existing, "rescheduled", { from: `${existing.date} ${existing.start_time}`, to: `${date} ${startTime}`, source });
          existingMoved = { appt: existing, unchanged: false };
          syncLead(lead.id);
          return existing.id;
        }
      }

      if (!force) assertRoom(shopId, date, slotHour, null);
      const newId = insertAppointment(cfg, {
        shop_id: shopId, kind: "appointment", lead_id: lead?.id ?? null,
        customer_name: snapshotName || null, customer_phone: snapshotPhone,
        vehicle, service, price: clean(input.price) ?? "", notes: clean(input.notes) ?? "",
        date, start_time: startTime, slot_hour: slotHour,
        duration_min: Number(input.durationMin) > 0 ? Number(input.durationMin) : cfg.durationMinutes,
        starts_at: iso(startsAt.getTime()), status: input.status || "scheduled", source,
      });
      if (input.status === "confirmed") db.prepare(`UPDATE appointments SET confirmed_at = datetime('now') WHERE id = ?`).run(newId);
      logEvent({ id: newId, shop_id: shopId }, "created", { source, date, startTime, slotHour, forced: !!force });
      if (lead) {
        if (vehicle && (!lead.lead_vehicle || lead.lead_vehicle === "your vehicle")) {
          db.prepare(`UPDATE leads SET lead_vehicle = ? WHERE id = ?`).run(vehicle, lead.id);
        }
        syncLead(lead.id);
      }
      return newId;
    })();

    const moved = existingMoved && !existingMoved.unchanged;
    let notice = null;
    if (!existingMoved?.unchanged) {
      syncReminders(id);
      markDirty(id);
      if (notify === "confirmation") notice = await sendNotice(id, moved ? "reschedule" : "confirmation");
    }
    return { appointment: shape(load(id)), rescheduled: !!moved, unchanged: !!existingMoved?.unchanged, notice };
  }

  /** Move an appointment to a new day/time (the slot it counts against is kept when the move is small). */
  async function reschedule(id, input = {}) {
    const { notify = "none", force = false, source = "dashboard" } = input;
    const before = load(id);
    if (!before) throw new SchedulingError("not_found", "Appointment not found.");
    if (before.kind === "block") throw new SchedulingError("blocked_edit", "Blocked time can't be moved. Unblock it instead.");
    if (!ACTIVE.includes(before.status)) throw new SchedulingError("not_active", `This appointment is ${before.status.replace("_", " ")}.`);
    const cfg = schedulingFor(before.shop_id);
    const date = input.date ?? before.date;
    const startTime = input.startTime ?? before.start_time;
    const startsAt = validateWhen(cfg, date, startTime, { allowPast: !!input.allowPast });

    let slotHour;
    if (input.slotHour !== undefined && input.slotHour !== null && input.slotHour !== "") slotHour = pickSlot(cfg, startTime, input.slotHour);
    else if (date === before.date && Math.abs(minutesOf(startTime) - minutesOf(before.start_time)) <= 60) slotHour = before.slot_hour;
    else slotHour = slotForTime(cfg, startTime);

    const changedTime = date !== before.date || startTime !== before.start_time;
    db.transaction(() => {
      if (!force && (date !== before.date || slotHour !== before.slot_hour)) assertRoom(before.shop_id, date, slotHour, id);
      db.prepare(`UPDATE appointments SET date = ?, start_time = ?, slot_hour = ?, starts_at = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(date, startTime, slotHour, iso(startsAt.getTime()), id);
      if (changedTime || slotHour !== before.slot_hour) {
        logEvent(before, "rescheduled", { from: `${before.date} ${before.start_time}`, to: `${date} ${startTime}`, slotHour, source });
      }
      syncLead(before.lead_id);
    })();

    let notice = null;
    if (changedTime || slotHour !== before.slot_hour) {
      syncReminders(id);
      markDirty(id);
      if (changedTime && notify !== "none") notice = await sendNotice(id, "reschedule");
    }
    return { appointment: shape(load(id)), notice };
  }

  /** Edit the details (vehicle, service, price, notes, customer name) without touching the time. */
  function updateDetails(id, input = {}) {
    const a = load(id);
    if (!a) throw new SchedulingError("not_found", "Appointment not found.");
    if (a.kind === "block") throw new SchedulingError("blocked_edit", "Blocked time has no details to edit.");
    const next = {
      vehicle: clean(input.vehicle) ?? a.vehicle, service: clean(input.service) ?? a.service,
      price: clean(input.price) ?? a.price, notes: clean(input.notes) ?? a.notes,
      customer_name: clean(input.customerName) || a.customer_name,
    };
    db.prepare(`UPDATE appointments SET vehicle = ?, service = ?, price = ?, notes = ?, customer_name = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(next.vehicle, next.service, next.price, next.notes, next.customer_name, id);
    if (a.lead_id && next.vehicle && clean(input.vehicle)) db.prepare(`UPDATE leads SET lead_vehicle = ? WHERE id = ?`).run(next.vehicle, a.lead_id);
    logEvent(a, "updated", { fields: Object.keys(input) });
    markDirty(id);
    return shape(load(id));
  }

  async function cancel(id, { reason = "cancelled", notify = "none" } = {}) {
    const a = load(id);
    if (!a) throw new SchedulingError("not_found", "Appointment not found.");
    if (a.status === "cancelled") return { appointment: shape(a), notice: null, already: true };
    db.prepare(`UPDATE appointments SET status = 'cancelled', cancelled_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`).run(id);
    logEvent(a, "cancelled", { reason });
    cancelPendingTexts(id);
    if (a.kind === "appointment") {
      syncLead(a.lead_id);
      try { hooks.onCancelled?.({ appointment: load(id), lead: leadRow(a.lead_id), reason }); }
      catch (e) { console.error("[Appointments] cancel hook failed (ignored):", e.message); }
    }
    queueMirror(id);
    const notice = notify !== "none" && a.kind === "appointment" && ACTIVE.includes(a.status) ? await sendNotice(id, "cancel") : null;
    return { appointment: shape(load(id)), notice };
  }

  function confirm(id, { source = "staff" } = {}) {
    const a = load(id);
    if (!a || a.kind !== "appointment") throw new SchedulingError("not_found", "Appointment not found.");
    if (!ACTIVE.includes(a.status)) throw new SchedulingError("not_active", `This appointment is ${a.status.replace("_", " ")}.`);
    if (a.status !== "confirmed") {
      db.prepare(`UPDATE appointments SET status = 'confirmed', confirmed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`).run(id);
      logEvent(a, "confirmed", { source });
    }
    return shape(load(id));
  }

  /** The job was done. `amountCents` is what they paid in total (needed for referred customers). */
  function complete(id, { amountCents = null } = {}) {
    const a = load(id);
    if (!a || a.kind !== "appointment") throw new SchedulingError("not_found", "Appointment not found.");
    if (a.status === "cancelled") throw new SchedulingError("not_active", "This appointment was cancelled.");
    const lead = leadRow(a.lead_id);
    hooks.beforeComplete?.({ appointment: a, lead, amountCents }); // may throw (e.g. amount_required)
    db.transaction(() => {
      db.prepare(`UPDATE appointments SET status = 'completed', completed_at = COALESCE(completed_at, datetime('now')), updated_at = datetime('now') WHERE id = ?`).run(id);
      logEvent(a, "completed", { amountCents });
      cancelPendingTexts(id);
      if (lead) {
        db.prepare(`
          UPDATE leads SET call_status = 'completed', completed_at = COALESCE(completed_at, datetime('now')),
            final_paid_cents = COALESCE(?, final_paid_cents)
          WHERE id = ?
        `).run(amountCents, lead.id);
        db.prepare(`UPDATE scheduled_jobs SET status = 'cancelled' WHERE lead_id = ? AND status = 'pending'`).run(lead.id);
      }
    })();
    let outcome = null;
    try { outcome = hooks.onCompleted?.({ appointment: load(id), lead: leadRow(a.lead_id), amountCents }) ?? null; }
    catch (e) { console.error("[Appointments] complete hook failed (ignored):", e.message); }
    markDirty(id);
    return { appointment: shape(load(id)), outcome };
  }

  function noShow(id) {
    const a = load(id);
    if (!a || a.kind !== "appointment") throw new SchedulingError("not_found", "Appointment not found.");
    if (!ACTIVE.includes(a.status)) throw new SchedulingError("not_active", `This appointment is ${a.status.replace("_", " ")}.`);
    db.prepare(`UPDATE appointments SET status = 'no_show', updated_at = datetime('now') WHERE id = ?`).run(id);
    logEvent(a, "no_show");
    cancelPendingTexts(id);
    syncLead(a.lead_id);
    markDirty(id);
    return shape(load(id));
  }

  /** Undo a mistaken completed / no-show mark. */
  function reopen(id, { force = false } = {}) {
    const a = load(id);
    if (!a || a.kind !== "appointment") throw new SchedulingError("not_found", "Appointment not found.");
    if (!["completed", "no_show"].includes(a.status)) throw new SchedulingError("not_active", "Only completed or no-show appointments can be reopened.");
    if (!force && a.status === "no_show") assertRoom(a.shop_id, a.date, a.slot_hour, id);
    db.prepare(`UPDATE appointments SET status = ?, completed_at = NULL, updated_at = datetime('now') WHERE id = ?`)
      .run(a.confirmed_at ? "confirmed" : "scheduled", id);
    logEvent(a, "reopened", { from: a.status });
    syncLead(a.lead_id);
    syncReminders(id);
    markDirty(id);
    return shape(load(id));
  }

  // ── blocks (time staff takes off the schedule) ────────────────────────────
  function block(shopId, date, slotHour, { source = "dashboard" } = {}) {
    const cfg = schedulingFor(shopId);
    if (!isRealDate(date)) throw new SchedulingError("bad_time", "Enter a valid date.");
    const h = pickSlot(cfg, `${String(slotHour).padStart(2, "0")}:00`, slotHour);
    const existing = db.prepare(`SELECT id FROM appointments WHERE shop_id = ? AND kind = 'block' AND date = ? AND slot_hour = ? AND status = 'scheduled'`).get(shopId, date, h);
    if (existing) return shape(load(existing.id));
    const startTime = `${String(h).padStart(2, "0")}:00`;
    const id = insertAppointment(cfg, {
      shop_id: shopId, kind: "block", lead_id: null, customer_name: "Blocked", customer_phone: null,
      vehicle: "", service: "", price: "", notes: "", date, start_time: startTime, slot_hour: h,
      duration_min: cfg.durationMinutes, starts_at: iso(zonedDateTime(date, startTime, cfg.timezone).getTime()),
      status: "scheduled", source,
    });
    logEvent({ id, shop_id: shopId }, "created", { block: true });
    queueMirror(id);
    return shape(load(id));
  }

  // ── reading ───────────────────────────────────────────────────────────────
  function listRange(shopId, fromDate, toDate, { includeCancelled = false } = {}) {
    const rows = db.prepare(`
      SELECT * FROM appointments WHERE shop_id = ? AND date >= ? AND date <= ? ${includeCancelled ? "" : "AND status != 'cancelled'"}
      ORDER BY date, start_time, id
    `).all(shopId, fromDate, toDate);
    return rows.map(shape);
  }
  const get = (id) => shape(load(id));
  function forLead(leadId) {
    return db.prepare(`SELECT * FROM appointments WHERE lead_id = ? ORDER BY starts_at DESC`).all(leadId).map(shape);
  }
  function history(id) {
    return db.prepare(`SELECT type, detail, created_at FROM appointment_events WHERE appointment_id = ? ORDER BY id`).all(id)
      .map((e) => ({ ...e, detail: e.detail ? JSON.parse(e.detail) : null }));
  }
  function texts(id) {
    return db.prepare(`
      SELECT r.id, r.kind, r.status, r.send_at, r.sent_at, r.note, r.body, d.status AS delivery_status, d.error_code, d.error_message
      FROM appointment_reminders r LEFT JOIN sms_deliveries d ON d.sid = r.sms_sid
      WHERE r.appointment_id = ? ORDER BY r.send_at, r.id
    `).all(id).map(({ error_code, error_message, ...t }) => ({
      ...t,
      delivery_error: ["failed", "undelivered"].includes(t.delivery_status) ? failureReason(error_code, error_message) : null,
    }));
  }

  // ── "Reply C to confirm" ──────────────────────────────────────────────────
  const CONFIRM_WORDS = /^(c|confirm|confirmed|yes|y|yep|yeah|yup|ok|okay|k|sure|will do|sounds good|see you then|👍)$/i;

  /**
   * If this inbound text is a plain "yes / C" answering one of our reminders (and we haven't said
   * anything else since), confirm the appointment and thank them. Returns true when it handled the
   * message, so the caller shouldn't also hand it to the AI.
   */
  async function handleConfirmReply(lead, text) {
    const t = String(text || "").trim().replace(/[.!\s]+$/g, "");
    if (!lead || !CONFIRM_WORDS.test(t)) return false;
    const lastOut = db.prepare(`SELECT id FROM sms_messages WHERE lead_id = ? AND direction = 'outbound' ORDER BY id DESC LIMIT 1`).get(lead.id);
    if (!lastOut) return false;
    const row = db.prepare(`
      SELECT * FROM appointment_reminders
      WHERE lead_id = ? AND sms_message_id = ? AND status = 'sent' AND kind IN ('7d', '3d', '24h') AND sent_at > ?
    `).get(lead.id, lastOut.id, iso(nowMs() - 48 * HOUR));
    if (!row) return false;
    const appt = load(row.appointment_id);
    if (!appt || !ACTIVE.includes(appt.status) || Date.parse(appt.starts_at) <= nowMs()) return false;
    confirm(appt.id, { source: "customer reply" });
    const cfg = schedulingFor(appt.shop_id);
    const body = renderMessage("confirmed", appt, cfg, zonedParts(now(), cfg.timezone).date);
    const sent = await sendSMS(lead.lead_phone, body, appt.shop_id);
    if (sent?.success !== false) db.prepare(`INSERT INTO sms_messages (lead_id, direction, body) VALUES (?, 'outbound', ?)`).run(lead.id, body);
    return true;
  }

  // ── bringing in appointments that already exist elsewhere ─────────────────
  /** Idempotent: an event already imported (same gcal_event_id) is skipped. */
  function importExternal(shopId, items) {
    const cfg = schedulingFor(shopId);
    let created = 0, skipped = 0;
    const planned = [];
    for (const it of items) {
      if (!it.gcalEventId || db.prepare(`SELECT 1 FROM appointments WHERE gcal_event_id = ?`).get(it.gcalEventId)) { skipped++; continue; }
      if (!isRealDate(it.date) || !TIME_RE.test(it.startTime || "")) { skipped++; continue; }
      const startsAt = zonedDateTime(it.date, it.startTime, cfg.timezone);
      const isPast = startsAt.getTime() < nowMs() - 3 * HOUR;
      let slotHour;
      try { slotHour = slotForTime(cfg, it.startTime); } catch { skipped++; continue; }
      const id = db.prepare(`
        INSERT INTO appointments (shop_id, kind, lead_id, customer_name, customer_phone, vehicle, service, price, notes,
          date, start_time, slot_hour, duration_min, starts_at, status, source, gcal_event_id, gcal_dirty)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'import', ?, 0)
      `).run(
        shopId, it.isBlock ? "block" : "appointment", it.leadId ?? null, it.name ?? null, it.phone ?? null,
        it.vehicle ?? "", it.service ?? "", it.price ?? "", it.notes ?? "",
        it.date, it.startTime, slotHour, it.durationMin || cfg.durationMinutes, iso(startsAt.getTime()),
        it.isBlock ? "scheduled" : isPast ? "completed" : it.confirmed ? "confirmed" : "scheduled", it.gcalEventId,
      ).lastInsertRowid;
      logEvent({ id: Number(id), shop_id: shopId }, "imported", { from: "google calendar" });
      if (!it.isBlock && !isPast) planned.push(Number(id));
      created++;
    }
    // Future imported appointments get the standard reminder ladder (no confirmation text: they already have one).
    for (const id of planned) syncReminders(id);
    return { created, skipped };
  }

  return {
    // booking
    book, reschedule, updateDetails, cancel, confirm, complete, noShow, reopen, block,
    // reading
    availability, listRange, get, forLead, history, texts, slotUsage,
    // texts + sync
    syncReminders, sendNotice, processDue, followUpContext, queueFollowUp, lastFollowUp, clockNow: () => now(), handleConfirmReply, retryMirrors, idle, workerLastRun,
    // misc
    importExternal, findLeadByPhone, slotForTime, shape, toE164,
  };
}
