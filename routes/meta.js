// Public endpoints for the booking page's tracking. The page is public, so there is no secret it could
// hold: these are limited instead to our own site, to ViewContent only (never Lead or Purchase), and
// to a modest number of calls per visitor.
import express from "express";
import { sendMetaEvent, buildUserData } from "../services/meta.js";
import { readMeta, bookingStatus } from "../services/meta-bookings.js";

const router = express.Router();

const ALLOWED_ORIGINS = ["https://www.purevisionhtx.com", "https://purevisionhtx.com", "http://localhost:3000"];
const PER_MINUTE = 30;
const recent = new Map(); // ip -> { minute, count }

function overLimit(ip) {
  const minute = Math.floor(Date.now() / 60000);
  const entry = recent.get(ip);
  if (!entry || entry.minute !== minute) {
    if (recent.size > 5000) recent.clear();
    recent.set(ip, { minute, count: 1 });
    return false;
  }
  return ++entry.count > PER_MINUTE;
}

router.post("/meta/event", (req, res) => {
  if (!ALLOWED_ORIGINS.includes(req.headers.origin)) return res.status(403).json({ error: "forbidden" });
  const meta = readMeta(req);
  const { event_name: name, event_id: eventId, content_name: contentName, value } = req.body ?? {};
  if (name !== "ViewContent" || !meta || typeof eventId !== "string" || !/^[A-Za-z0-9-]{8,80}$/.test(eventId)) {
    return res.status(400).json({ error: "bad request" });
  }
  if (overLimit(meta.ip)) return res.status(429).json({ error: "too many requests" });

  res.status(202).json({ received: true });
  if (!meta.track) return;
  const amount = Number(value);
  sendMetaEvent("ViewContent", {
    event_id: eventId,
    event_source_url: meta.sourceUrl,
    user_data: buildUserData({ fbp: meta.fbp, fbc: meta.fbc, ip: meta.ip, userAgent: meta.userAgent }),
    custom_data: {
      content_name: String(contentName || "").slice(0, 100) || undefined,
      value: Number.isFinite(amount) && amount > 0 && amount < 10000 ? amount : undefined,
      currency: "USD",
    },
  });
});

router.get("/meta/booking-status", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(bookingStatus(req.query.b));
});

export default router;
