// Meta Conversions API. The browser pixel sends the same events with the same event_id, so Meta
// counts each one once.
import crypto from "node:crypto";

// "Pure Vision Tints — Booking Page". The only dataset this app may send to.
export const PIXEL_ID = "3090696731262136";

const sha256 = (v) => crypto.createHash("sha256").update(v).digest("hex");
const hashed = (v) => (v ? [sha256(v)] : undefined);
const clean = (v) => String(v ?? "").trim().toLowerCase();

/** Digits only, including the US country code: (832) 512-3301 → 18325123301. */
export function normalizeMetaPhone(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  return digits.length === 10 ? `1${digits}` : digits;
}

/**
 * Meta's user_data: contact details are hashed, the browser identifiers are sent as they are.
 * "there" is the placeholder name for a lead who never gave one.
 */
export function buildUserData({ email, phone, name, fbp, fbc, ip, userAgent, externalId } = {}) {
  const [first, ...rest] = clean(name).split(/\s+/).filter(Boolean);
  const data = {
    em: hashed(clean(email)),
    ph: hashed(normalizeMetaPhone(phone)),
    fn: first && first !== "there" ? hashed(first) : undefined,
    ln: hashed(rest.join(" ")),
    external_id: externalId ? hashed(String(externalId)) : undefined,
    fbp: fbp || undefined,
    fbc: fbc || undefined,
    client_ip_address: ip || undefined,
    client_user_agent: userAgent || undefined,
  };
  return Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined));
}

/**
 * Sends one website event. Never throws, so a Meta outage can't break a booking or a payment.
 * Callers that must not be slowed down simply don't await it.
 */
export async function sendMetaEvent(eventName, { event_id, event_source_url, user_data, custom_data } = {}) {
  const token = process.env.META_CAPI_ACCESS_TOKEN;
  if (!token) {
    console.warn(`[Meta CAPI] META_CAPI_ACCESS_TOKEN not set — skipping ${eventName}`);
    return { success: false, skipped: true };
  }

  const body = {
    data: [{
      event_name: eventName,
      event_time: Math.floor(Date.now() / 1000),
      event_id,
      action_source: "website",
      event_source_url: event_source_url || undefined,
      user_data: user_data || {},
      custom_data: custom_data || undefined,
    }],
  };
  if (process.env.META_TEST_EVENT_CODE) body.test_event_code = process.env.META_TEST_EVENT_CODE;

  try {
    // The URL holds the token, so it is never logged.
    const resp = await fetch(
      `https://graph.facebook.com/v21.0/${PIXEL_ID}/events?access_token=${encodeURIComponent(token)}`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) },
    );
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      console.error(`[Meta CAPI] ${eventName} rejected (${resp.status}):`, data.error?.error_user_msg || data.error?.message || "no reason given");
      return { success: false };
    }
    console.log(`[Meta CAPI] ${eventName} sent (${event_id}) — events_received: ${data.events_received}`);
    return { success: true };
  } catch (e) {
    console.error(`[Meta CAPI] ${eventName} failed:`, e.name === "TimeoutError" ? "timed out" : "could not reach Meta");
    return { success: false };
  }
}
