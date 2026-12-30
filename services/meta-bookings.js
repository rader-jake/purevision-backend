// Ties website bookings to Meta events: what the booking page sent, what was checked out, and the
// one Purchase per paid booking.
import { db } from "../db/connection.js";
import { sendMetaEvent, buildUserData } from "./meta.js";

const BOOKING_SITE = () => process.env.BOOKING_SITE_URL || "https://www.purevisionhtx.com";
const DEPOSIT = 20;
const DEFAULT_VALUE = 299; // the Tesla / grand opening special

const text = (v, max = 500) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const bookingId = (v) => (typeof v === "string" && /^[A-Za-z0-9-]{8,64}$/.test(v) ? v : null);
const email = (v) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text(v, 200) ?? "") ? text(v, 200).toLowerCase() : null);

export const clientIp = (req) =>
  (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket?.remoteAddress || null;

/** The booking page's `meta` object, cleaned up. Everything in it is untrusted. */
export function readMeta(req) {
  const m = req.body?.meta;
  if (!m || typeof m !== "object") return null;
  return {
    bookingId: bookingId(m.booking_id),
    track: m.track !== false,
    lead: m.lead === true,
    email: email(m.email),
    fbp: text(m.fbp, 200),
    fbc: text(m.fbc, 300),
    sourceUrl: text(m.source_url),
    landingUrl: text(m.landing_url),
    utmSource: text(m.utm_source, 100),
    utmCampaign: text(m.utm_campaign, 200),
    utmContent: text(m.utm_content, 200),
    ip: clientIp(req),
    userAgent: req.headers["user-agent"] || null,
  };
}

/** Email and UTMs on the lead, for our own reporting. */
export function saveAttribution(leadId, meta) {
  db.prepare(`
    UPDATE leads SET
      lead_email   = COALESCE(?, lead_email),
      utm_source   = COALESCE(?, utm_source),
      utm_campaign = COALESCE(?, utm_campaign),
      utm_content  = COALESCE(?, utm_content),
      landing_url  = COALESCE(?, landing_url)
    WHERE id = ?
  `).run(meta.email, meta.utmSource, meta.utmCampaign, meta.utmContent, meta.landingUrl, leadId);
}

const userData = (meta, { name, phone, externalId }) => buildUserData({
  email: meta.email, phone, name, externalId,
  fbp: meta.fbp, fbc: meta.fbc, ip: meta.ip, userAgent: meta.userAgent,
});

/** Lead: name and phone submitted, before any payment. */
export function trackLead(meta, { leadId, name, phone, service }) {
  saveAttribution(leadId, meta);
  if (!meta.lead || !meta.track || !meta.bookingId) return Promise.resolve({ skipped: true });
  return sendMetaEvent("Lead", {
    event_id: `${meta.bookingId}-lead`,
    event_source_url: meta.sourceUrl,
    user_data: userData(meta, { name, phone, externalId: leadId }),
    custom_data: service ? { content_name: service } : undefined,
  });
}

/** Where Square sends the customer after paying. */
export const confirmationUrl = (id) => `${BOOKING_SITE()}/booking-confirmed?b=${encodeURIComponent(id)}`;

/** Remembers a website checkout and reports InitiateCheckout. */
export function trackCheckout(meta, { orderId, leadId, name, phone, service, value }) {
  if (!orderId || !meta.bookingId) return Promise.resolve({ skipped: true });
  const amount = Number.isFinite(value) && value > 0 ? value : DEFAULT_VALUE;
  db.prepare(`
    INSERT OR REPLACE INTO meta_checkouts
      (order_id, booking_id, lead_id, track, value, service, name, phone, email, fbp, fbc, client_ip, user_agent,
       source_url, landing_url, utm_source, utm_campaign, utm_content)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(orderId, meta.bookingId, leadId ?? null, meta.track ? 1 : 0, amount, service ?? null, name ?? null, phone ?? null,
    meta.email, meta.fbp, meta.fbc, meta.ip, meta.userAgent, meta.sourceUrl, meta.landingUrl,
    meta.utmSource, meta.utmCampaign, meta.utmContent);
  if (leadId) saveAttribution(leadId, meta);
  if (!meta.track) return Promise.resolve({ skipped: true });
  return sendMetaEvent("InitiateCheckout", {
    event_id: `${meta.bookingId}-checkout`,
    event_source_url: meta.sourceUrl,
    user_data: userData(meta, { name, phone, externalId: leadId }),
    custom_data: { currency: "USD", value: amount, content_name: service ?? undefined },
  });
}

/**
 * Called by the payment webhook for every completed payment. Does nothing unless the order came from
 * the booking page. Square repeats these notices, so the send is claimed first; if Meta doesn't take
 * it, the claim is released and the next notice tries again (same event_id, so never counted twice).
 */
export async function sendPurchase(orderId) {
  const row = db.prepare(`SELECT * FROM meta_checkouts WHERE order_id = ?`).get(orderId);
  if (!row) return { skipped: true };
  db.prepare(`UPDATE meta_checkouts SET paid_at = COALESCE(paid_at, datetime('now')) WHERE order_id = ?`).run(orderId);
  if (!row.track) return { skipped: true };

  // One Purchase per booking, even if the customer made a second deposit link and paid both.
  const claim = db.prepare(`
    UPDATE meta_checkouts SET purchase_sent_at = datetime('now')
    WHERE order_id = ? AND NOT EXISTS (SELECT 1 FROM meta_checkouts WHERE booking_id = ? AND purchase_sent_at IS NOT NULL)
  `).run(orderId, row.booking_id);
  if (!claim.changes) return { skipped: true };

  const result = await sendMetaEvent("Purchase", {
    event_id: `${row.booking_id}-purchase`,
    event_source_url: row.source_url || row.landing_url,
    user_data: buildUserData({
      email: row.email, phone: row.phone, name: row.name, externalId: row.lead_id,
      fbp: row.fbp, fbc: row.fbc, ip: row.client_ip, userAgent: row.user_agent,
    }),
    custom_data: { currency: "USD", value: row.value, deposit: DEPOSIT, content_name: row.service ?? undefined },
  });
  if (!result.success) db.prepare(`UPDATE meta_checkouts SET purchase_sent_at = NULL WHERE order_id = ?`).run(orderId);
  return result;
}

/** For the confirmation page. No personal details: just whether this booking's deposit arrived. */
export function bookingStatus(id) {
  if (!bookingId(id)) return { paid: false };
  const row = db.prepare(`SELECT * FROM meta_checkouts WHERE booking_id = ? AND paid_at IS NOT NULL ORDER BY paid_at LIMIT 1`).get(id);
  if (!row) return { paid: false };
  return { paid: true, track: !!row.track, value: row.value, content_name: row.service };
}
