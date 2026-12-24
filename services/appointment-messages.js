// The wording of every appointment text. Plain, short, no links (carriers filter links to numbers that
// haven't texted first). A shop can replace any of these via `messages` in config/scheduling.js:
//   messages: { "24h": (ctx) => `...` }
import { friendlyDay, friendlyTime } from "./tz.js";

const firstName = (name) => {
  const n = String(name || "").trim().split(/\s+/)[0];
  return !n || /^(there|customer|unknown)$/i.test(n) ? "there" : n.charAt(0).toUpperCase() + n.slice(1);
};

/** "your Tesla Model 3" when we know the vehicle, otherwise "your vehicle". */
function vehicleBit(vehicle) {
  const v = String(vehicle || "").trim();
  return v && v.toLowerCase() !== "your vehicle" ? `your ${v}` : "your vehicle";
}

/** Context handed to every template. `today` is the shop-local date (YYYY-MM-DD) when the text goes out. */
export function buildContext(appt, cfg, today) {
  const when = friendlyTime(appt.start_time);
  const day = friendlyDay(appt.date);
  let dayWord = day;
  if (today) {
    if (appt.date === today) dayWord = "today";
    else {
      const t = new Date(`${today}T00:00:00Z`);
      t.setUTCDate(t.getUTCDate() + 1);
      if (appt.date === t.toISOString().slice(0, 10)) dayWord = "tomorrow";
    }
  }
  return {
    first: firstName(appt.customer_name),
    shop: cfg.shopName,
    address: cfg.address,
    when, day, dayWord,
    dayWhen: `${day} at ${when}`,                   // "Tue, Dec 22 at 10:30 AM"
    dayWordWhen: `${dayWord} at ${when}`,           // "tomorrow at 10:30 AM"
    vehicle: vehicleBit(appt.vehicle),
  };
}

const DEFAULTS = {
  confirmation: (c) =>
    `Hi ${c.first}, you're booked at ${c.shop} for ${c.dayWhen}. ${c.address ? `We're at ${c.address}. ` : ""}Text us here if anything changes!`,
  reschedule: (c) =>
    `Hi ${c.first}, your appointment at ${c.shop} has been moved to ${c.dayWhen}. ${c.address ? `We're at ${c.address}. ` : ""}Let us know if that doesn't work for you.`,
  cancel: (c) =>
    `Hi ${c.first}, your appointment at ${c.shop} on ${c.dayWhen} has been cancelled. Text us anytime if you'd like to rebook.`,
  "7d": (c) =>
    `Hi ${c.first}, a heads up from ${c.shop}: your appointment is a week away, ${c.dayWhen}. Text us if you need to change anything.`,
  "3d": (c) =>
    `Hi ${c.first}, ${c.shop} here. Your appointment is coming up on ${c.dayWhen}${c.address ? ` at ${c.address}` : ""}. See you then!`,
  "24h": (c) =>
    `Hi ${c.first}, reminder from ${c.shop}: your appointment is ${c.dayWordWhen}${c.address ? ` at ${c.address}` : ""}. Reply C to confirm, or text us if you need to reschedule.`,
  "2h": (c) =>
    `Hi ${c.first}, we're all set for ${c.vehicle} at ${c.when} ${c.dayWord === "today" ? "today" : `on ${c.day}`}${c.address ? ` at ${c.address}` : ""}. See you soon!`,
  confirmed: (c) => `Perfect, you're confirmed for ${c.dayWhen}. See you then!`,
};

export function renderMessage(kind, appt, cfg, today) {
  const ctx = buildContext(appt, cfg, today);
  const fn = cfg.messages?.[kind] ?? DEFAULTS[kind];
  if (!fn) throw new Error(`No appointment message for kind "${kind}"`);
  return fn(ctx);
}

export const REMINDER_KINDS = ["7d", "3d", "24h", "2h"];
export const NOTICE_KINDS = ["confirmation", "reschedule", "cancel"];
// Sent after the job is done; their wording is stored on the row when they are queued.
export const POST_JOB_KINDS = ["review", "referral"];
