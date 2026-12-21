// Decides WHICH reminders an appointment gets. Pure function: no database, no clock of its own.
//
// Principles (standard appointment-reminder practice):
//  - Confirm right away (handled separately), then remind on a ladder that gets denser as the day nears.
//  - Never put a reminder right on top of the confirmation: each rung is skipped unless it would go out
//    at least `minLeadMinutes` after the booking.
//  - Same-day bookings are likely to show up, so they only get the short "2 hours" nudge, and only if
//    there's a real gap before the appointment.
//  - Don't repeat yourself: if the same kind of reminder went out recently for this appointment (e.g. it
//    was nudged 10 minutes ago and then moved by 30 minutes), skip it.

/**
 * @param {object}  p
 * @param {number}  p.startsAtMs   when the appointment starts
 * @param {number}  p.nowMs
 * @param {Array}   p.ladder       config reminders: [{ key, beforeMinutes, minLeadMinutes, askConfirm }]
 * @param {Object<string, number>} [p.recentlySentMs]  kind → when one of that kind was last sent for this appointment
 * @param {number}  [p.repeatGapMs]  default 12 hours
 * @returns {Array<{ kind: string, sendAtMs: number }>} in the order they'll go out
 */
export function planReminders({ startsAtMs, nowMs, ladder, recentlySentMs = {}, repeatGapMs = 12 * 3_600_000 }) {
  const out = [];
  for (const rung of ladder) {
    const sendAtMs = startsAtMs - rung.beforeMinutes * 60_000;
    const minLead = (rung.minLeadMinutes ?? 0) * 60_000;
    if (sendAtMs - nowMs < minLead) continue; // too soon after booking (or already in the past)
    const last = recentlySentMs[rung.key];
    if (last && nowMs - last < repeatGapMs) continue;
    out.push({ kind: rung.key, sendAtMs });
  }
  return out.sort((a, b) => a.sendAtMs - b.sendAtMs);
}
