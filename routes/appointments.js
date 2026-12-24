// Staff routes for the schedule. The dashboard talks to /admin/appointments/*; the older calendar
// routes (/admin/calendar-week, /admin/create-appointment …) are kept as thin wrappers so a dashboard
// that hasn't been redeployed yet keeps working while the backend moves ahead.
import express from "express";
import crypto from "node:crypto";
import { db } from "../db/connection.js";
import { schedulingFor } from "../config/scheduling.js";
import { appointments, SchedulingError, APPT_SHOP as SHOP, importCalendarOnce } from "../services/appointments.js";
import { isRealDate, addDaysStr } from "../services/tz.js";
import { referrals, safeReferral } from "../services/referrals.js";
import { buildToday, dismissItem } from "../services/today.js";
import { statusCallbackUrl } from "../services/sms-delivery.js";
import { draftFollowUp, sendFollowUp } from "../services/after-job.js";
import { FOLLOW_UPS } from "../config/follow-ups.js";

const router = express.Router();

function secretOk(given) {
  const want = process.env.MANUAL_ENTRY_SECRET;
  if (!want || typeof given !== "string") return false;
  const a = Buffer.from(given), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// POST routes send the secret in the body; the older GET routes put it in the query string.
const staffOnly = (req, res, next) =>
  secretOk(req.body?.secret ?? req.query?.secret) ? next() : res.status(403).json({ error: "Unauthorized" });

// Turns the engine's errors into clear HTTP answers; anything unexpected is a 500 that never leaks internals.
function fail(res, e, label) {
  if (e instanceof SchedulingError) {
    const status = e.code === "not_found" ? 404 : ["slot_full", "amount_required", "not_active", "not_completed", "already_sent", "opted_out"].includes(e.code) ? 409 : 400;
    return res.status(status).json({
      error: e.message, code: e.code,
      ...(e.code === "slot_full" ? { can_force: true, conflicts: e.conflicts ?? [] } : {}),
      ...(e.code === "amount_required" ? { amount_required: true } : {}),
    });
  }
  console.error(`[Appointments] ${label} failed:`, e);
  return res.status(500).json({ error: "Something went wrong on our side. Try again." });
}

const noticeOut = (n) => (n ? { status: n.status, note: n.note ?? null } : null);
const wantsText = (v) => v === true || v === "true" || v === 1;
const str = (v) => (typeof v === "string" ? v : v == null ? undefined : String(v));
const idOf = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);
const cents = (dollars) => {
  if (dollars === undefined || dollars === null || dollars === "") return null;
  const c = Math.round(Number(dollars) * 100);
  if (!Number.isFinite(c) || c <= 0 || c > 5_000_000) throw new SchedulingError("bad_amount", "Enter the total amount the customer paid.");
  return c;
};

function rangeOut(from, to) {
  const cfg = schedulingFor(SHOP);
  return {
    appointments: appointments.listRange(SHOP, from, to),
    config: { slots: cfg.slots, capacityPerSlot: cfg.capacityPerSlot, durationMinutes: cfg.durationMinutes, timezone: cfg.timezone },
  };
}

// ─── READ ────────────────────────────────────────────────────────────────────
router.post("/admin/appointments/range", staffOnly, (req, res) => {
  const { from, to } = req.body;
  if (!isRealDate(from) || !isRealDate(to) || to < from || to > addDaysStr(from, 62)) {
    return res.status(400).json({ error: "from and to must be dates (YYYY-MM-DD), at most about two months apart" });
  }
  res.json(rangeOut(from, to));
});

router.post("/admin/appointments/detail", staffOnly, (req, res) => {
  const a = appointments.get(idOf(req.body.id));
  if (!a || a.shop_id !== SHOP) return res.status(404).json({ error: "Appointment not found" });
  res.json({ appointment: a, history: appointments.history(a.id), texts: appointments.texts(a.id) });
});

router.post("/admin/appointments/for-lead", staffOnly, (req, res) => {
  const leadId = idOf(req.body.lead_id);
  if (!leadId) return res.status(400).json({ error: "lead_id required" });
  res.json({ appointments: appointments.forLead(leadId).filter((a) => a.shop_id === SHOP) });
});

// ─── TODAY PAGE ──────────────────────────────────────────────────────────────
router.post("/admin/today", staffOnly, (req, res) => {
  try {
    res.json(buildToday({ db, appointments, shopId: SHOP, cfg: schedulingFor(SHOP), callbackConfigured: !!statusCallbackUrl(), followUps: FOLLOW_UPS[SHOP] }));
  } catch (e) { fail(res, e, "today"); }
});

router.post("/admin/today/dismiss", staffOnly, (req, res) => {
  if (!dismissItem(db, SHOP, req.body.key)) return res.status(400).json({ error: "Unknown item" });
  res.json({ success: true });
});

// ─── AFTER THE JOB ───────────────────────────────────────────────────────────
const ownAppointment = (id) => {
  const a = appointments.get(idOf(id));
  if (!a || a.shop_id !== SHOP) throw new SchedulingError("not_found", "Appointment not found.");
  return a.id;
};

router.post("/admin/follow-ups/draft", staffOnly, (req, res) => {
  try { res.json(draftFollowUp(ownAppointment(req.body.id), str(req.body.kind))); }
  catch (e) { fail(res, e, "follow-up draft"); }
});

router.post("/admin/follow-ups/send", staffOnly, async (req, res) => {
  try {
    const notice = await sendFollowUp(ownAppointment(req.body.id), str(req.body.kind), str(req.body.body), { again: wantsText(req.body.again) });
    res.json({ success: true, notice: noticeOut(notice) });
  } catch (e) { fail(res, e, "follow-up send"); }
});

// ─── WRITE ───────────────────────────────────────────────────────────────────
router.post("/admin/appointments/book", staffOnly, async (req, res) => {
  const b = req.body;
  try {
    const r = await appointments.book({
      shopId: SHOP, leadId: idOf(b.lead_id),
      customer: b.new_customer ? { name: str(b.new_customer.name), phone: str(b.new_customer.phone) } : undefined,
      date: b.date, startTime: b.start_time, slotHour: b.slot_hour,
      vehicle: str(b.vehicle), service: str(b.service), price: str(b.price), notes: str(b.notes),
      notify: wantsText(b.notify) ? "confirmation" : "none",
      additional: wantsText(b.additional), force: wantsText(b.force), source: "dashboard",
    });
    res.json({ success: true, appointment: r.appointment, rescheduled: r.rescheduled, unchanged: r.unchanged, notice: noticeOut(r.notice) });
  } catch (e) { fail(res, e, "book"); }
});

router.post("/admin/appointments/reschedule", staffOnly, async (req, res) => {
  const b = req.body;
  try {
    const r = await appointments.reschedule(idOf(b.id), {
      date: b.date, startTime: b.start_time, slotHour: b.slot_hour,
      notify: wantsText(b.notify) ? "confirmation" : "none", force: wantsText(b.force), source: "dashboard",
    });
    res.json({ success: true, appointment: r.appointment, notice: noticeOut(r.notice) });
  } catch (e) { fail(res, e, "reschedule"); }
});

router.post("/admin/appointments/update", staffOnly, (req, res) => {
  const b = req.body;
  try {
    res.json({ success: true, appointment: appointments.updateDetails(idOf(b.id), { vehicle: str(b.vehicle), service: str(b.service), price: str(b.price), notes: str(b.notes), customerName: str(b.customer_name) }) });
  } catch (e) { fail(res, e, "update"); }
});

router.post("/admin/appointments/cancel", staffOnly, async (req, res) => {
  try {
    const r = await appointments.cancel(idOf(req.body.id), { reason: "cancelled by staff", notify: wantsText(req.body.notify) ? "text" : "none" });
    res.json({ success: true, appointment: r.appointment, notice: noticeOut(r.notice) });
  } catch (e) { fail(res, e, "cancel"); }
});

router.post("/admin/appointments/confirm", staffOnly, (req, res) => {
  try { res.json({ success: true, appointment: appointments.confirm(idOf(req.body.id), { source: "staff" }) }); }
  catch (e) { fail(res, e, "confirm"); }
});

router.post("/admin/appointments/no-show", staffOnly, (req, res) => {
  try { res.json({ success: true, appointment: appointments.noShow(idOf(req.body.id)) }); }
  catch (e) { fail(res, e, "no-show"); }
});

router.post("/admin/appointments/reopen", staffOnly, (req, res) => {
  try { res.json({ success: true, appointment: appointments.reopen(idOf(req.body.id), { force: wantsText(req.body.force) }) }); }
  catch (e) { fail(res, e, "reopen"); }
});

router.post("/admin/appointments/complete", staffOnly, (req, res) => {
  try {
    const r = appointments.complete(idOf(req.body.id), { amountCents: cents(req.body.amount) });
    res.json({ success: true, appointment: r.appointment, referral_counted: !!r.outcome?.referral_counted });
  } catch (e) { fail(res, e, "complete"); }
});

router.post("/admin/appointments/block", staffOnly, (req, res) => {
  try { res.json({ success: true, appointment: appointments.block(SHOP, req.body.date, Number(req.body.slot_hour)) }); }
  catch (e) { fail(res, e, "block"); }
});

router.post("/admin/appointments/unblock", staffOnly, async (req, res) => {
  try {
    const a = appointments.get(idOf(req.body.id));
    if (!a || a.kind !== "block") return res.status(404).json({ error: "Blocked time not found" });
    await appointments.cancel(a.id, { reason: "unblocked" });
    res.json({ success: true });
  } catch (e) { fail(res, e, "unblock"); }
});

// Re-pushes anything that didn't reach Google Calendar, and (when asked) pulls existing events in.
router.post("/admin/appointments/sync-calendar", staffOnly, async (req, res) => {
  try {
    const imported = wantsText(req.body.import) ? await importCalendarOnce(SHOP, { force: true }) : null;
    await appointments.retryMirrors();
    const stuck = db.prepare(`SELECT COUNT(*) AS n FROM appointments WHERE shop_id = ? AND gcal_dirty = 1 AND date >= date('now', '-1 day')`).get(SHOP).n;
    res.json({ success: true, imported, still_unsynced: stuck });
  } catch (e) { fail(res, e, "sync-calendar"); }
});

// ═════════════════════════════════════════════════════════════════════════════
// OLDER CALENDAR ROUTES (kept so an older dashboard build keeps working)
// ═════════════════════════════════════════════════════════════════════════════
const legacyId = (v) => {
  if (v == null) return null;
  const s = String(v);
  if (/^\d{1,9}$/.test(s) && appointments.get(Number(s))) return Number(s);
  return db.prepare(`SELECT id FROM appointments WHERE gcal_event_id = ?`).get(s)?.id ?? null;
};

// The shape the first dashboard expects (plus the new fields the new dashboard reads).
function legacyEvent(a) {
  const cfg = schedulingFor(a.shop_id);
  return {
    id: String(a.id),
    summary: a.is_block ? "🚫 Blocked — Personal" : `${cfg.eventPrefix}${a.customer_name || "Customer"}`,
    start: a.starts_at, end: a.ends_at,
    hour: a.slot_hour, date: a.date,           // "hour" is the slot it counts against, so it lands in the right grid row
    isBlocked: a.is_block, lead_id: a.lead_id,
    vehicle: a.vehicle, service: a.service, price: a.price, phone: a.customer_phone, notes: a.notes,
    appointment_id: a.id, status: a.status, start_time: a.start_time, slot_hour: a.slot_hour,
  };
}

router.get("/admin/calendar-week", staffOnly, (req, res) => {
  const { start } = req.query;
  if (!isRealDate(start)) return res.status(400).json({ error: "start must be YYYY-MM-DD" });
  res.json({ events: appointments.listRange(SHOP, start, addDaysStr(start, 6)).map(legacyEvent) });
});

router.post("/admin/block-slot", staffOnly, (req, res) => {
  try {
    const a = appointments.block(SHOP, req.body.date, Number(req.body.hour));
    res.json({ success: true, eventId: String(a.id) });
  } catch (e) { fail(res, e, "block-slot"); }
});

// The old dashboard used this one route to remove both blocks and (when cancelling) appointments.
router.post("/admin/unblock-slot", staffOnly, async (req, res) => {
  try {
    const id = legacyId(req.body.eventId);
    if (!id) return res.json({ success: true });
    await appointments.cancel(id, { reason: "removed from the calendar" });
    res.json({ success: true });
  } catch (e) { fail(res, e, "unblock-slot"); }
});

router.post("/admin/create-appointment", staffOnly, async (req, res) => {
  const b = req.body;
  const hour = Number(b.hour);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return res.status(400).json({ error: "A valid date (YYYY-MM-DD) and hour (0-23) are required" });
  try {
    const r = await appointments.book({
      shopId: SHOP, leadId: idOf(b.lead_id),
      customer: b.new_customer ? { name: str(b.new_customer.name), phone: str(b.new_customer.phone), vehicle: str(b.new_customer.vehicle) } : undefined,
      date: b.date, startTime: `${String(hour).padStart(2, "0")}:00`,
      vehicle: str(b.vehicle), service: str(b.service), price: str(b.price), notes: str(b.notes),
      force: wantsText(b.force), additional: true, source: "dashboard",
    });
    res.json({ success: true, eventId: String(r.appointment.id), lead_id: r.appointment.lead_id });
  } catch (e) { fail(res, e, "create-appointment"); }
});

router.get("/admin/appointment-details", staffOnly, (req, res) => {
  const id = legacyId(req.query.eventId);
  const a = id ? appointments.get(id) : null;
  if (!a) return res.status(404).json({ error: "Appointment not found" });
  const lead = a.lead_id ? db.prepare(`SELECT id, lead_name, lead_phone, lead_vehicle, call_status, booked_at, deposit_sent, deposit_paid FROM leads WHERE id = ?`).get(a.lead_id) : null;
  res.json({ success: true, appointment: { ...legacyEvent(a), description: "" }, lead });
});

router.post("/admin/update-appointment", staffOnly, async (req, res) => {
  const b = req.body;
  const id = legacyId(b.eventId);
  if (!id) return res.status(404).json({ error: "Appointment not found" });
  try {
    const has = (v) => v !== undefined && v !== null;
    if (has(b.date) || has(b.hour)) {
      await appointments.reschedule(id, { date: b.date, startTime: has(b.hour) ? `${String(Number(b.hour)).padStart(2, "0")}:00` : undefined, force: wantsText(b.force), source: "dashboard" });
    }
    appointments.updateDetails(id, { vehicle: str(b.vehicle), service: str(b.service), price: str(b.price), notes: str(b.notes) });
    res.json({ success: true });
  } catch (e) { fail(res, e, "update-appointment"); }
});

router.post("/admin/cancel-appointment", staffOnly, async (req, res) => {
  const id = legacyId(req.body.eventId);
  if (!id) {
    // The event is already gone, but the customer may still be marked booked: release them like before.
    const leadId = idOf(req.body.lead_id);
    if (leadId) {
      db.prepare(`UPDATE leads SET call_status = 'pending', booked_at = NULL WHERE id = ? AND shop_id = ? AND call_status IN ('booked', 'confirmed')`).run(leadId, SHOP);
      safeReferral("void on cancel", () => referrals.voidReferral({ shopId: SHOP, leadId, reason: "cancelled" }));
    }
    return res.json({ success: true, lead_id: leadId });
  }
  try {
    const a = appointments.get(id);
    await appointments.cancel(id, { reason: "cancelled by staff" });
    res.json({ success: true, lead_id: a?.lead_id ?? null });
  } catch (e) { fail(res, e, "cancel-appointment"); }
});

export default router;
