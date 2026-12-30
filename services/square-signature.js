// Square signs each webhook with HMAC-SHA256 over the notification URL plus the exact body it sent.
import crypto from "node:crypto";

const notificationUrl = () =>
  process.env.SQUARE_WEBHOOK_URL ||
  (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}/webhooks/square` : null);

export function squareSignatureProblem(req) {
  const key = process.env.SQUARE_WEBHOOK_SECRET;
  const url = notificationUrl();
  if (!key || !url) return "not configured";
  const given = Buffer.from(req.headers["x-square-hmacsha256-signature"] || "");
  if (!given.length) return "no signature";
  const expected = Buffer.from(crypto.createHmac("sha256", key).update(url + (req.rawBody ?? "")).digest("base64"));
  return given.length === expected.length && crypto.timingSafeEqual(given, expected) ? null : "signature mismatch";
}
