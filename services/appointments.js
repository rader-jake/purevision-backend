// The live appointment service: the engine from appointments-core.js wired to our database, Twilio,
// the Google Calendar mirror and the referral program.
import { db } from "../db/connection.js";
import { createAppointmentService, SchedulingError } from "./appointments-core.js";
import { sendSMS } from "./sms.js";
import { calendarMirror, importFromGoogle } from "./calendar-mirror.js";
import { referrals, safeReferral } from "./referrals.js";

export { SchedulingError };
export const APPT_SHOP = "pure-vision-tints";

// Tests pin the clock here (texts only go out 8 AM-8 PM, so "now" must be predictable); production never sets it.
let clockOverride = null;
export const setClockForTests = (d) => { clockOverride = d ? new Date(d) : null; };

export const appointments = createAppointmentService({
  db,
  now: () => clockOverride ?? new Date(),
  sendSMS,
  mirror: calendarMirror,
  hooks: {
    // A cancelled booking can't produce a successful referral (the friend can be referred again later).
    onCancelled: ({ appointment, lead }) => {
      if (lead) safeReferral("void on cancel", () => referrals.voidReferral({ shopId: appointment.shop_id, leadId: lead.id, phone: lead.lead_phone, reason: "cancelled" }));
    },
    // A referred customer's job only counts with the amount they paid.
    beforeComplete: ({ appointment, lead, amountCents }) => {
      if (!lead || amountCents) return;
      const ref = safeReferral("lookup", () => referrals.activeReferralFor(appointment.shop_id, { leadId: lead.id, phone: lead.lead_phone }));
      if (ref?.status === "pending") {
        throw new SchedulingError("amount_required", "This customer was referred. Enter the total they paid so the referral counts.");
      }
    },
    onCompleted: ({ appointment, lead, amountCents }) => {
      if (!lead) return null;
      const result = amountCents
        ? safeReferral("complete referral", () => referrals.markCompleted({ shopId: appointment.shop_id, leadId: lead.id, phone: lead.lead_phone, revenueCents: amountCents }))
        : null;
      safeReferral("issue code", () => referrals.ensureCode(appointment.shop_id, lead.lead_phone, lead.lead_name)); // they're a customer now
      return { referral_counted: !!result?.changed };
    },
  },
});

/** Pulls existing Google Calendar events in (first run only unless forced). Never throws. */
export async function importCalendarOnce(shopId = APPT_SHOP, { force = false } = {}) {
  try {
    if (!force && db.prepare(`SELECT 1 FROM appointments WHERE shop_id = ? LIMIT 1`).get(shopId)) return { skipped: "already has appointments" };
    const r = await importFromGoogle(appointments, shopId);
    console.log(`[Appointments] Imported from Google Calendar: ${r.created} new, ${r.skipped} skipped`);
    return r;
  } catch (e) {
    console.error("[Appointments] Calendar import failed (will not block startup):", e.message);
    return { error: e.message };
  }
}

/** Splits "YYYY-MM-DD HH:MM" (what the AI and booking page send) into its parts; null if it isn't one. */
export function splitDateTime(str) {
  const m = String(str || "").trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})/);
  return m ? { date: m[1], startTime: `${m[2].padStart(2, "0")}:${m[3]}` } : null;
}
