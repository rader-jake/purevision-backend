// Manual (and later automatic) texts to customers whose job is done.
import { schedulingFor } from "../config/scheduling.js";
import { FOLLOW_UPS } from "../config/follow-ups.js";
import { appointments, SchedulingError } from "./appointments.js";
import { referrals, referralLink } from "./referrals.js";
import { reviewText, referralText } from "./after-job-messages.js";
import { daysBetween, zonedParts } from "./tz.js";

/** The customer's personal link. A finished job makes someone a customer, so they can always have one. */
function linkFor(shopId, phone, name) {
  let code = referrals.ensureCode(shopId, phone, name);
  if (!code) {
    referrals.importKnownCustomers(shopId, [{ phone, name }]);
    code = referrals.ensureCode(shopId, phone, name);
  }
  if (!code) throw new SchedulingError("no_phone", "This customer needs a valid phone number for a referral link.");
  return referralLink(code.code);
}

/** The text we'd send, and everything staff should know before sending it. */
export function draftFollowUp(appointmentId, kind) {
  const { appointment, lead, phone, optedOut, previous, sendsAt } = appointments.followUpContext(appointmentId, kind);
  const cfg = schedulingFor(appointment.shop_id);
  const rules = FOLLOW_UPS[appointment.shop_id];
  if (!rules) throw new SchedulingError("not_found", "After-job texts aren't set up for this shop.");

  const name = lead?.lead_name || appointment.customer_name;
  const days = daysBetween(appointment.date, zonedParts(appointments.clockNow(), cfg.timezone).date);
  const windowsOk = days >= rules.windowsOkAfterDays;
  let body;
  if (kind === "review") {
    body = reviewText({ name, shop: cfg.shopName, reviewUrl: rules.reviewUrl, windowsOk });
  } else {
    const program = referrals.getProgram(appointment.shop_id);
    if (!program.active) throw new SchedulingError("not_found", "The referral program is turned off.");
    body = referralText({ name, shop: cfg.shopName, link: linkFor(appointment.shop_id, phone, name), discountCents: program.discount_cents, raffle: rules.raffle });
  }
  return {
    body, name, phone, opted_out: optedOut, windows_ok: windowsOk, days_since: days,
    sends_at: sendsAt, previous,
  };
}

export function sendFollowUp(appointmentId, kind, body, { again = false } = {}) {
  return appointments.queueFollowUp(appointmentId, kind, body, { again });
}
