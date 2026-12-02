import express from "express";
import { db } from "../db/connection.js";
import { sendSMS, sendSMSWithPhoto } from "../services/sms.js";
import { createDepositLink } from "../services/square.js";
import {
  gcal,
  APPOINTMENT_SLOTS,
  getCentralDateString,
  getCentralHour,
  bookGoogleCalendarEvent,
  centralToDate,
  centralDayRange,
  parseCentral,
  slotsForDate,
} from "../services/calendar.js";
import { cancelAllJobsForLead } from "../workers/follow-ups.js";
import { locationForDate } from "../services/locations.js";
import { last10 } from "../services/fire-text.js";
import { referrals, ReferralError, REFERRAL_SHOP } from "../services/referrals.js";

// Re-validates server-side and records the referral. Never throws.
function tryApplyReferral(code, phone, leadId, source) {
  try {
    const r = referrals.attach({ shopId: REFERRAL_SHOP, code, phone, leadId, source: source === "code" ? "code" : "link" });
    return { applied: true, discount_cents: r.discount_cents };
  } catch (e) {
    if (e instanceof ReferralError) {
      return { applied: false, reason: e.reason === "invalid_code" || e.reason === "bad_phone" ? e.reason : "not_eligible" };
    }
    console.error("[Referral] apply failed (booking continues):", e.message);
    return { applied: false, reason: "error" };
  }
}

const router = express.Router();

// ─── WHICH LEAD IS A TOOL CALL ABOUT? ────────────────────────────────────────
// Tool calls come from the AI, which may format the phone differently from how it's stored
// ("713-408-6089" vs "+17134086089"). Match on lead_id when we have it, otherwise on the last
// 10 digits, so a link or booking is always tied to the right lead.
export function findLeadForTool(args) {
  if (args.lead_id) {
    const byId = db.prepare(`SELECT * FROM leads WHERE id = ?`).get(args.lead_id);
    if (byId) return byId;
  }
  const digits = last10(args.lead_phone);
  if (digits.length !== 10) return null;
  return db.prepare(`
    SELECT * FROM leads
    WHERE substr(replace(replace(replace(replace(replace(lead_phone, '+', ''), '-', ''), ' ', ''), '(', ''), ')', ''), -10) = ?
    ORDER BY created_at DESC LIMIT 1
  `).get(digits) ?? null;
}

// ─── ROUTE: GET AVAILABILITY ──────────────────────────────────────────────────
router.post("/tools/get-availability", async (req, res) => {
  const raw  = req.body;
  const args = raw.args || raw;
  const date = args.date;
  if (!date) {
    return res.json({
      response:        "We have 9AM, 12PM, and 3PM available tomorrow. Which works best for you?",
      available_slots: ["9AM", "12PM", "3PM"],
    });
  }
  try {
    const checkDate = centralToDate(date, 12);
    const dateStr   = getCentralDateString(checkDate);
    if (!locationForDate(dateStr)) {
      return res.json({
        response:        "We're closed January 1 to 3 while we move to our new Houston location. Appointments there start January 4.",
        available_slots: [],
        date:            dateStr,
      });
    }
    const { start: dayStart, end: dayEnd } = centralDayRange(dateStr);
    const response = await gcal.events.list({
      calendarId:   process.env.GOOGLE_CALENDAR_ID,
      timeMin:      dayStart.toISOString(),
      timeMax:      dayEnd.toISOString(),
      singleEvents: true,
      orderBy:      "startTime",
    });
    const existingEvents = response.data.items || [];
    const bookedHours = existingEvents.map(event => {
      const start = new Date(event.start.dateTime || event.start.date);
      return getCentralHour(start);
    });
    const availableSlots = slotsForDate(dateStr).filter(slot => !bookedHours.includes(slot.hour));
    const friendlyDate = checkDate.toLocaleDateString("en-US", {
      weekday: "long", month: "long", day: "numeric", timeZone: "America/Chicago",
    });
    if (availableSlots.length === 0) {
      return res.json({
        response:        `Unfortunately we're fully booked on ${friendlyDate}. Would you like me to check another day?`,
        available_slots: [],
        date:            dateStr,
        friendly_date:   friendlyDate,
      });
    }
    return res.json({
      response:        `We have ${availableSlots.map(s => s.label).join(", ")} available on ${friendlyDate}. Which works best for you?`,
      available_slots: availableSlots.map(s => s.label),
      date:            dateStr,
      friendly_date:   friendlyDate,
    });
  } catch (err) {
    console.error("[Availability Tool] Error:", err.message);
    const labels = slotsForDate(date).map(s => s.label);
    return res.json({
      response:        labels.length ? `We have ${labels.slice(0, 3).join(", ")} available. Which works best for you?` : "Let me double-check that day and get right back to you.",
      available_slots: labels.slice(0, 3),
    });
  }
});

// ─── ROUTE: GET EPOXY AVAILABILITY ───────────────────────────────────────────
router.post('/tools/get-epoxy-availability', async (req, res) => {
  const raw  = req.body;
  const args = raw.args || raw;
  const date = args.date;

  if (!date) {
    return res.json({
      response:        'We have morning and afternoon slots available. What day works for you?',
      available_slots: ['9AM', '12PM', '3PM', '6PM']
    });
  }

  try {
    const checkDate = centralToDate(date, 12);
    const dateStr   = getCentralDateString(checkDate);
    const { start: dayStart, end: dayEnd } = centralDayRange(dateStr);

    const response = await gcal.events.list({
      calendarId:   process.env.EPOXY_CALENDAR_ID,
      timeMin:      dayStart.toISOString(),
      timeMax:      dayEnd.toISOString(),
      singleEvents: true,
      orderBy:      'startTime',
    });

    const bookedHours = (response.data.items || []).map(e => {
      return getCentralHour(new Date(e.start.dateTime || e.start.date));
    });

    const ESTIMATE_SLOTS = [
      { label: '9AM',  hour: 9  },
      { label: '12PM', hour: 12 },
      { label: '3PM',  hour: 15 },
      { label: '6PM',  hour: 18 },
    ];

    const available = ESTIMATE_SLOTS.filter(s => !bookedHours.includes(s.hour));
    const friendlyDate = checkDate.toLocaleDateString('en-US', {
      weekday: 'long', month: 'long', day: 'numeric', timeZone: 'America/Chicago'
    });

    if (!available.length) {
      return res.json({ response: `We're fully booked on ${friendlyDate}. Would another day work for you?`, available_slots: [] });
    }

    return res.json({
      response:        `We have ${available.map(s => s.label).join(', ')} available on ${friendlyDate}. Which works best for you?`,
      available_slots: available.map(s => s.label),
      date:            dateStr,
      friendly_date:   friendlyDate
    });
  } catch(e) {
    console.error('[Epoxy Availability] Error:', e.message);
    return res.json({
      response:        'We have 9AM, 12PM, 3PM, and 6PM available. Which works for you?',
      available_slots: ['9AM', '12PM', '3PM', '6PM']
    });
  }
});

// ─── ROUTE: BOOK APPOINTMENT DIRECTLY ────────────────────────────────────────
router.post("/tools/book-appointment", async (req, res) => {
  console.log("\n[Book Tool] Called with:", JSON.stringify(req.body, null, 2));

  const raw              = req.body;
  const args             = raw.args || raw;
  const lead_name        = args.lead_name;
  const lead_phone       = args.lead_phone;
  const lead_vehicle     = args.lead_vehicle;
  const lead_special     = args.lead_special;
  const appointment_time = args.appointment_time;

  if (!appointment_time) {
    return res.json({
      response: "I wasn't able to lock in that time. Can you confirm the day and time again?",
      success: false,
    });
  }

  try {
    const lead = findLeadForTool(args);
    if (lead) {
      db.prepare(`UPDATE leads SET booked_at = ?, call_status = 'booked' WHERE id = ?`).run(appointment_time, lead.id);
      // Cancel any pending follow-up jobs for this lead
      db.prepare(`UPDATE scheduled_jobs SET status = 'cancelled' WHERE lead_id = ? AND status = 'pending'`)
        .run(lead.id);
    }

    const leadObj = {
      lead_name:    lead_name    || "Customer",
      lead_phone:   lead_phone   || "",
      lead_vehicle: lead_vehicle || "your vehicle",
      lead_special: lead_special || "Ceramic Special",
      booked_at:    appointment_time,
    };

    await bookGoogleCalendarEvent(leadObj);

    const date = parseCentral(appointment_time);
    const friendlyTime = date.toLocaleString("en-US", {
      weekday: "long", month: "long", day: "numeric",
      hour: "numeric", minute: "2-digit", timeZone: "America/Chicago",
    });
    return res.json({
      response: `You're officially locked in for ${friendlyTime}! We look forward to taking care of your ${lead_vehicle || "vehicle"}.`,
    });

  } catch (err) {
    console.error("[Book Tool] Error:", err.message);
    return res.json({
      response: `You're confirmed for ${appointment_time}. We look forward to seeing you!`,
      success: true,
    });
  }
});

// ─── ROUTE: BOOK EPOXY ESTIMATE ───────────────────────────────────────────────
router.post('/tools/book-estimate', async (req, res) => {
  const raw  = req.body;
  const args = raw.args || raw;
  const { lead_name, lead_phone, lead_address, project_type, appointment_time } = args;

  if (!appointment_time) {
    return res.json({ response: "I wasn't able to lock that in. Can you confirm the day and time again?", success: false });
  }

  try {
    const appointmentDate = parseCentral(appointment_time);
    const endDate = new Date(appointmentDate.getTime() + 60 * 60 * 1000);

    await gcal.events.insert({
      calendarId: process.env.EPOXY_CALENDAR_ID,
      requestBody: {
        summary:     `Free Estimate — ${lead_name}`,
        description: `Project: ${project_type || 'Epoxy Flooring'}\nAddress: ${lead_address || 'TBD'}\nPhone: ${lead_phone}`,
        start: { dateTime: appointmentDate.toISOString(), timeZone: 'America/Chicago' },
        end:   { dateTime: endDate.toISOString(),         timeZone: 'America/Chicago' },
      }
    });

    const lead = db.prepare(`SELECT id FROM leads WHERE lead_phone = ?`).get(lead_phone);
    if (lead) {
      db.prepare(`UPDATE leads SET booked_at = ?, call_status = 'booked', lead_vehicle = ? WHERE id = ?`)
        .run(appointment_time, lead_address || 'Address TBD', lead.id);
      cancelAllJobsForLead(lead.id);
    }

    const friendlyTime = appointmentDate.toLocaleString('en-US', {
      weekday: 'long', month: 'long', day: 'numeric',
      hour: 'numeric', minute: '2-digit', timeZone: 'America/Chicago'
    });

    return res.json({
      response: `You're all set! Ling will come by ${lead_address} on ${friendlyTime} for your free estimate. See you then! 🙌`,
      success: true
    });
  } catch(e) {
    console.error('[Book Estimate] Error:', e.message);
    return res.json({
      response: `You're confirmed for ${appointment_time}. Ling will reach out to confirm the address. Looking forward to it!`,
      success: true
    });
  }
});

// ─── ROUTE: SEND DEPOSIT LINK ────────────────────────────────────────────────
router.post("/tools/send-deposit", async (req, res) => {
  console.log("\n[Deposit Tool] Called with:", JSON.stringify(req.body, null, 2));

  const raw = req.body;
  const args = raw.args || raw;

  const lead = findLeadForTool(args);
  const phone = lead?.lead_phone || args.lead_phone;

  if (last10(phone).length !== 10) {
    console.error(`[Deposit Tool] Refusing to send — no valid phone (got ${JSON.stringify(args.lead_phone)}, lead ${lead?.id ?? "not found"})`);
    return res.json({
      response: "I wasn't able to send the deposit link because I don't have a valid phone number for them. Ask them to confirm their number.",
      success: false,
    });
  }

  try {
    // 1. Create Square payment link via REST API (no SDK)
    const { depositUrl, orderId } = await createDepositLink(phone);

    // Store the order ID FIRST so the Square webhook can match the payment to this lead,
    // whether or not the text below goes through.
    if (lead) {
      db.prepare(`UPDATE leads SET square_order_id = ? WHERE id = ?`).run(orderId, lead.id);
    } else {
      console.warn(`[Deposit Tool] No lead found for ${phone} — order ${orderId} is not tied to anyone`);
    }

    // Send text first, then the link alone in a second message (phones auto-detect standalone URLs)
    const intro = await sendSMS(phone, `Here's your $20 deposit link to lock in your spot and qualify for the special at Pure Vision Tints — it goes toward your final price 👇`, lead?.shop_id);
    const link  = await sendSMS(phone, depositUrl, lead?.shop_id);

    if (!link.success) {
      console.error(`[Deposit Tool] Link text FAILED for lead ${lead?.id ?? "?"}: ${link.error}`);
      return res.json({
        response: "The deposit link did NOT reach their phone. Do not tell them it was sent — tell them you'll have the owner send it over shortly.",
        success: false,
      });
    }
    if (!intro.success) console.warn(`[Deposit Tool] Intro text failed but the link was delivered: ${intro.error}`);

    if (lead) {
      db.prepare(`UPDATE leads SET deposit_sent = 1 WHERE id = ?`).run(lead.id);
      db.prepare(`INSERT INTO sms_messages (lead_id, direction, body) VALUES (?, ?, ?)`)
        .run(lead.id, 'outbound', `Deposit link sent: ${depositUrl}`);
    }

    return res.json({
      response: "I just sent the $20 deposit link to your phone! Once you complete it you're officially locked in at the special price. It only takes a minute 👍",
      deposit_url: depositUrl,
      success: true,
    });

  } catch (err) {
    console.error("[Deposit Tool] Error:", err.message);
    return res.json({
      response: "Something went wrong creating the deposit link, so it was NOT sent. Do not tell them it was sent — tell them you'll have the owner send it over shortly.",
      success: false,
    });
  }
});

// ─── ROUTE: CREATE DEPOSIT LINK (booking page — no SMS, returned directly) ───
// Used by the booking page instead of /tools/book-appointment + /tools/send-deposit.
// The appointment is NOT booked on the calendar here — it's stored as "pending"
// on the lead and only booked by the Square webhook once payment actually completes.
// No SMS is sent from this route: the booking page shows the deposit_url as a button instead.
router.post("/tools/create-deposit-link", async (req, res) => {
  console.log("\n[Create Deposit Link Tool] Called with:", JSON.stringify(req.body, null, 2));

  const raw              = req.body;
  const args              = raw.args || raw;
  const lead_phone        = args.lead_phone;
  const appointment_time  = args.appointment_time;
  // The booking page now saves the lead as soon as name + phone are entered (before a
  // special/time is chosen), so refresh these here with the final selections.
  const { lead_name, lead_vehicle, lead_special } = args;
  const quote_total = Number.isFinite(Number(args.quote_total)) && Number(args.quote_total) > 0 ? Math.round(Number(args.quote_total)) : null;
  // Ad-attribution data from the booking page, used later for the Meta Purchase event
  const { fbp, fbc, source_url } = args;
  // Optional, unchecked-by-default checkbox on the booking page. Only people who tick it get the abandoned-deposit nudge.
  const smsConsent = args.sms_consent === true || args.sms_consent === 1 || args.sms_consent === "true" ? 1 : 0;
  const clientIp = (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket?.remoteAddress || null;
  const userAgent = req.headers["user-agent"] || null;

  if (!lead_phone || !appointment_time) {
    return res.json({
      success: false,
      response: "I wasn't able to create your deposit link. Please confirm your phone number and appointment time.",
    });
  }

  try {
    // 1. Create Square payment link via REST API (no SDK)
    const { depositUrl, orderId } = await createDepositLink(lead_phone);

    // 2. Store the order ID + the requested appointment time on the lead so the
    //    Square webhook can find it and book the calendar once payment completes
    const lead = db.prepare(`SELECT id, shop_id FROM leads WHERE lead_phone = ? ORDER BY created_at DESC LIMIT 1`).get(lead_phone);
    if (lead) {
      db.prepare(`
        UPDATE leads
        SET deposit_sent = 1, square_order_id = ?, pending_appointment_time = ?,
            meta_fbp = ?, meta_fbc = ?, meta_user_agent = ?, meta_ip = ?, meta_source_url = ?,
            lead_name = COALESCE(?, lead_name),
            lead_vehicle = COALESCE(?, lead_vehicle),
            lead_special = COALESCE(?, lead_special),
            quote_total = COALESCE(?, quote_total),
            sms_consent = MAX(COALESCE(sms_consent, 0), ?),
            sms_consent_at = CASE WHEN ? = 1 THEN datetime('now') ELSE sms_consent_at END,
            sms_consent_url = CASE WHEN ? = 1 THEN ? ELSE sms_consent_url END
        WHERE id = ?
      `).run(orderId, appointment_time, fbp || null, fbc || null, userAgent, clientIp, source_url || null,
             lead_name || null, lead_vehicle || null, lead_special || null, quote_total,
             smsConsent, smsConsent, smsConsent, source_url || null, lead.id);

      // If they opted in and don't pay within ~3 minutes, text them once (cancelled automatically
      // when the deposit is paid — see cancelAllJobsForLead in the Square webhook).
      const consented = db.prepare(`SELECT sms_consent FROM leads WHERE id = ?`).get(lead.id)?.sms_consent === 1;
      const alreadyNudged = db.prepare(`SELECT id FROM scheduled_jobs WHERE lead_id = ? AND job_type = 'deposit_nudge' LIMIT 1`).get(lead.id);
      if (consented && !alreadyNudged) {
        db.prepare(`
          INSERT INTO scheduled_jobs (lead_id, shop_id, job_type, attempt, send_at)
          VALUES (?, ?, 'deposit_nudge', 1, datetime('now', '+3 minutes'))
        `).run(lead.id, lead.shop_id);
      }
    } else {
      console.warn(`[Create Deposit Link Tool] No lead found for phone ${lead_phone} — deposit link created but not linked to a lead`);
    }

    // Referral booking page only. Sits after everything above, wrapped so that a problem here can
    // never stop the customer getting their deposit link. Regular bookings send no code, so their
    // response is exactly what it always was.
    const referral = args.referral_code
      ? tryApplyReferral(args.referral_code, lead_phone, lead?.id ?? null, args.referral_source)
      : null;

    return res.json({
      success: true,
      deposit_url: depositUrl,
      ...(referral ? { referral } : {}),
    });

  } catch (err) {
    console.error("[Create Deposit Link Tool] Error:", err.message);
    return res.json({
      success: false,
      response: "Something went wrong creating your deposit link. Please try again or text us directly.",
    });
  }
});

// ─── ROUTE: CHECK DEPOSIT STATUS ─────────────────────────────────────────────
router.post("/tools/check-deposit-status", async (req, res) => {
  const raw = req.body;
  const args = raw.args || raw;
  const lead_phone = args.lead_phone;

  if (!lead_phone) {
    return res.json({
      status: "unknown",
      response: "No worries — just complete the deposit link I sent and you'll get an automatic confirmation!",
    });
  }

  const lead = findLeadForTool(args);

  if (!lead) {
    return res.json({ status: "unknown", response: "Complete the deposit link within 24 hours to lock in your spot!" });
  }

  if (lead.deposit_paid === 1) {
    return res.json({
      status: "paid",
      response: `Your deposit is confirmed! You're officially locked in for your appointment. We'll take great care of your ${lead.lead_vehicle} 🙌`,
    });
  }

  if (lead.deposit_sent === 1) {
    return res.json({
      status: "pending",
      response: "The deposit link was sent but hasn't been completed yet. No rush — you have 24 hours. Once paid you'll get an automatic confirmation 👍",
    });
  }

  return res.json({ status: "not_sent", response: "Let me send you the deposit link now!" });
});

// ─── ROUTE: SCHEDULE CUSTOM FOLLOW-UP ────────────────────────────────────────
router.post('/tools/schedule-followup', async (req, res) => {
  const raw = req.body;
  const args = raw.args || raw;
  const { lead_phone, send_at, message } = args;

  if (!lead_phone || !send_at) {
    return res.json({
      response: "I wasn't able to schedule that follow-up. Can you confirm the phone number and when to follow up?",
      success: false,
    });
  }

  try {
    const lead = findLeadForTool(args);
    if (!lead) {
      return res.json({ response: "I couldn't find that lead to schedule a follow-up.", success: false });
    }

    const sendAtDate = parseCentral(send_at);
    if (isNaN(sendAtDate.getTime())) {
      throw new Error(`Could not parse send_at: ${send_at}`);
    }
    const sendAtUtc = sendAtDate.toISOString().slice(0, 19).replace('T', ' ');

    db.prepare(`
      INSERT INTO scheduled_jobs (lead_id, shop_id, job_type, attempt, send_at, custom_message)
      VALUES (?, ?, 'custom_followup', 1, ?, ?)
    `).run(lead.id, lead.shop_id, sendAtUtc, message || null);

    return res.json({
      response: "Got it — I'll follow up then!",
      success: true,
    });
  } catch (err) {
    console.error("[Schedule Followup Tool] Error:", err.message);
    return res.json({
      response: "I wasn't able to schedule that follow-up right now, but I've made a note to reach back out.",
      success: false,
    });
  }
});

export default router;
