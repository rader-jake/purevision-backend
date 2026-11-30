import { db } from "../db/connection.js";
import { createReferralService, ReferralError } from "./referral-core.js";

export { ReferralError };
export const REFERRAL_SHOP = "pure-vision-tints";
export const referrals = createReferralService(db);

/** Where a customer's personal link points. */
export function referralLink(code) {
  const base = process.env.REFERRAL_BOOKING_URL || "https://purevision-booking.vercel.app/referral-booking";
  return `${base}?ref=${encodeURIComponent(code)}`;
}

/**
 * Referral side effects must NEVER break booking, payments or cancellations. Wrap every call made
 * from an existing flow in this: failures are logged and swallowed.
 */
export function safeReferral(label, fn, fallback = null) {
  try {
    return fn();
  } catch (e) {
    console.error(`[Referral] ${label} failed (ignored): ${e.message}`);
    return fallback;
  }
}
