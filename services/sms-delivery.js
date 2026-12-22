// The live delivery log, wired to our database.
import { db } from "../db/connection.js";
import { createDeliveryLog } from "./sms-delivery-core.js";

export const deliveries = createDeliveryLog(db);

/** Where Twilio should report delivery results; null when we don't have a public https address. */
export function statusCallbackUrl() {
  const base = process.env.TWILIO_WEBHOOK_BASE_URL
    || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : "");
  return /^https:\/\//.test(base) ? `${base.replace(/\/$/, "")}/webhook/sms/status` : null;
}

/** Logging must never break or delay a send. */
export function recordDelivery(entry) {
  try { deliveries.record(entry); }
  catch (e) { console.error("[SMS] Couldn't record delivery:", e.message); }
}
