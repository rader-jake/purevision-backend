// Who may call the tool routes and the dashboard's data routes:
//   - the text agent running in this server (X-Internal-Token)
//   - the dashboard's server, after its own sign-in (X-Admin-Secret = MANUAL_ENTRY_SECRET)
//   - the booking page, for the two tool routes it needs: our site's origin, rate limited.
//     An Origin header can be faked outside a browser, so the rate limit is the real guard there.
// Rejection is switched on with API_AUTH_ENFORCE=1. Until then, requests that would be rejected are
// logged, so any caller nobody knew about shows up before it is cut off.
import crypto from 'node:crypto';
import { over, visitorIp } from './rate-limit.js';
import { BOOKING_ORIGINS } from './origins.js';

/** New on every start. Only code in this process can know it. */
export const INTERNAL_TOKEN = crypto.randomBytes(32).toString('hex');

const TEN_MINUTES = 10 * 60_000;
const HOUR = 60 * 60_000;

// Tool routes the booking page calls from the visitor's browser, with calls allowed per address per 10 minutes
export const BOOKING_PAGE_LIMITS = { '/get-availability': 300, '/create-deposit-link': 20 };
// send-deposit texts whatever number it is given, so unknown callers are held down even before enforcement
export const UNKNOWN_TEXT_LIMIT = { perIp: 10, total: 30 };

function matches(given, expected) {
  if (typeof given !== 'string' || !given || !expected) return false;
  const hash = v => crypto.createHash('sha256').update(v).digest();
  return crypto.timingSafeEqual(hash(given), hash(expected));
}

const isStaff = req => matches(req.get('x-internal-token'), INTERNAL_TOKEN)
  || matches(req.get('x-admin-secret'), process.env.MANUAL_ENTRY_SECRET);

const enforcing = () => process.env.API_AUTH_ENFORCE === '1';

/** Rejects when enforcing, otherwise logs. Returns true if the request was answered. */
function refuse(req, res) {
  const who = `${req.method} ${req.baseUrl}${req.path} from ${req.get('origin') || req.get('user-agent') || 'unknown caller'}`;
  if (enforcing()) {
    console.warn(`[Access] Rejected ${who}`);
    res.status(401).json({ error: 'Unauthorized' });
    return true;
  }
  console.warn(`[Access] Unauthenticated ${who} (will be rejected once API_AUTH_ENFORCE=1)`);
  return false;
}

const tooMany = (res, req) => {
  console.warn(`[Access] Rate limit reached for ${req.baseUrl}${req.path}`);
  return res.status(429).json({ error: 'Too many requests' });
};

/** For router.use('/tools', guardTools). */
export function guardTools(req, res, next) {
  if (isStaff(req)) return next();
  const path = req.path.replace(/\/+$/, '').toLowerCase();

  const limit = Object.hasOwn(BOOKING_PAGE_LIMITS, path) ? BOOKING_PAGE_LIMITS[path] : null;
  if (limit) {
    if (!BOOKING_ORIGINS.includes(req.get('origin')) && refuse(req, res)) return;
    if (over(`tools${path}:${visitorIp(req)}`, limit, TEN_MINUTES)) return tooMany(res, req);
    return next();
  }

  if (refuse(req, res)) return;
  if (path === '/send-deposit'
    && (over(`deposit:${visitorIp(req)}`, UNKNOWN_TEXT_LIMIT.perIp, HOUR) || over('deposit:all', UNKNOWN_TEXT_LIMIT.total, HOUR))) {
    return tooMany(res, req);
  }
  next();
}

/**
 * For the dashboard's data routes. `req.staff` lets a route skip its old shared password, which is
 * readable in the previous dashboard's code and stops working once enforcement is on.
 */
export function guardDashboard(req, res, next) {
  req.staff = isStaff(req);
  if (!req.staff && refuse(req, res)) return;
  next();
}
