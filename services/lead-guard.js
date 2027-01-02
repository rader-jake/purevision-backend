// Protects the public lead webhooks, which can make the business number text any phone.
//
// Once LEAD_WEBHOOK_SECRET is set, a request needs one of:
//   - the X-Webhook-Secret header (Go High Level, forms, our website's demo signup)
//   - the dashboard's admin secret in the body (the demo button)
//   - to be the booking page saving a lead. It runs in the visitor's browser, which can't hold a
//     secret, and its requests never send a text. The Origin check can be faked outside a browser,
//     which is why only the text-free request is let through.
// Until the secret is set, everything is accepted, rate limited, and logged.
import crypto from 'node:crypto';
import { over, visitorIp } from './rate-limit.js';
import { BOOKING_ORIGINS } from './origins.js';

const TEN_MINUTES = 10 * 60_000;
const HOUR = 60 * 60_000;

export const LIMITS = {
  // Known senders: high enough for a burst of real leads
  trusted: { perIp: 120, ipWindow: TEN_MINUTES },
  // Booking page saves: no shared cap, so a flood can't stop other customers from booking
  textless: { perIp: 30, ipWindow: TEN_MINUTES },
  // Unknown senders that would trigger a text. The shared cap holds even if addresses are faked.
  texting: { perIp: 10, ipWindow: HOUR, total: 30 },
};

export { resetLimits } from './rate-limit.js';

function matches(given, expected) {
  if (typeof given !== 'string' || !given || !expected) return false;
  const hash = v => crypto.createHash('sha256').update(v).digest();
  return crypto.timingSafeEqual(hash(given), hash(expected));
}

/** `textless` says whether a request is a booking page save, which the route stores without texting. */
export function guardLeadWebhook({ acceptsAdminSecret = false, textless = () => false } = {}) {
  return (req, res, next) => {
    const secret = process.env.LEAD_WEBHOOK_SECRET;
    const { shopId } = req.params;
    const trusted = matches(req.get('x-webhook-secret'), secret)
      || (acceptsAdminSecret && matches(req.body?.secret, process.env.MANUAL_ENTRY_SECRET));
    const kind = trusted ? 'trusted' : textless(req) ? 'textless' : 'texting';

    if (!trusted) {
      const bookingPage = kind === 'textless' && shopId === 'pure-vision-tints'
        && BOOKING_ORIGINS.includes(req.get('origin'));
      if (!bookingPage) {
        const from = `${shopId} from ${req.get('origin') || req.get('user-agent') || 'unknown sender'}`;
        if (secret) {
          console.warn(`[Lead Webhook] Rejected request without the secret: ${from}`);
          return res.status(401).json({ error: 'Unauthorized' });
        }
        console.warn(`[Lead Webhook] No secret on request (will be rejected once LEAD_WEBHOOK_SECRET is set): ${from}`);
      }
    }

    const ip = visitorIp(req);
    const { perIp, ipWindow, total } = LIMITS[kind];
    if (over(`${kind}:${ip}`, perIp, ipWindow) || (total && over(`${kind}:all`, total, HOUR))) {
      console.warn(`[Lead Webhook] Rate limit reached (${kind}) for ${shopId}`);
      return res.status(429).json({ error: 'Too many requests' });
    }
    next();
  };
}
