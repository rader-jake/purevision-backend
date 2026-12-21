// Per-shop scheduling rules. Adding a shop to the scheduling system = adding one entry here.
// Nothing in services/appointments-core.js is specific to any one business.
//
//   slots                bookable start times shown on the grid / offered by the AI and booking page
//   capacityPerSlot      how many appointments one slot can hold
//   durationMinutes      length of an appointment (the Google Calendar event uses this)
//   minNoticeMinutes     the AI / booking page won't offer a slot that starts sooner than this
//   reminders            the reminder ladder (see services/reminder-policy.js for how it is applied)
//   sendWindow           texts only go out between these local hours (8 → 20 = 8 AM to 8 PM)
//
// A staff member may book an exact time such as 10:30; it still uses up the slot at or before it (the
// 10 AM slot), so "2 per slot" is never exceeded by moving people around within a slot.

const REMINDERS_STANDARD = [
  // beforeMinutes: how long before the appointment it goes out.
  // minLeadMinutes: it is only sent if it would go out at least this long AFTER the booking is made,
  // so a reminder never lands right on top of the confirmation.
  { key: "7d",  beforeMinutes: 7 * 1440, minLeadMinutes: 12 * 60, askConfirm: false },
  { key: "3d",  beforeMinutes: 3 * 1440, minLeadMinutes: 12 * 60, askConfirm: false },
  { key: "24h", beforeMinutes: 1440,     minLeadMinutes: 12 * 60, askConfirm: true },
  // Same-day bookings are likely to show, so the 2-hour nudge only goes out when there's a real gap.
  { key: "2h",  beforeMinutes: 120,      minLeadMinutes: 4 * 60,  askConfirm: false },
];

export const SCHEDULING = {
  "pure-vision-tints": {
    shopId: "pure-vision-tints",
    shopName: "Pure Vision Tints",
    timezone: "America/Chicago",
    address: "4108 Dawn Street, Houston, TX 77025",
    eventPrefix: "Tint Appointment — ",   // Google Calendar titles look like "<prefix><customer name>"
    slots: [
      { label: "10AM", hour: 10 }, { label: "12PM", hour: 12 }, { label: "2PM", hour: 14 },
      { label: "4PM", hour: 16 }, { label: "6PM", hour: 18 },
    ],
    capacityPerSlot: 2,
    durationMinutes: 90,
    minNoticeMinutes: 60,
    reminders: REMINDERS_STANDARD,
    sendWindow: { startHour: 8, endHour: 20 },
    // Replaces the default wording for any of: confirmation, reschedule, cancel, 7d, 3d, 24h, 2h (see appointment-messages.js)
    messages: {},
  },
};

const DEFAULT = {
  shopName: "our shop",
  timezone: "America/Chicago",
  address: "",
  eventPrefix: "Appointment — ",
  slots: [
    { label: "9AM", hour: 9 }, { label: "11AM", hour: 11 }, { label: "1PM", hour: 13 },
    { label: "3PM", hour: 15 }, { label: "5PM", hour: 17 },
  ],
  capacityPerSlot: 1,
  durationMinutes: 120,
  minNoticeMinutes: 60,
  reminders: REMINDERS_STANDARD,
  sendWindow: { startHour: 8, endHour: 20 },
  messages: {},
};

/** The scheduling rules for a shop (a sensible default for shops that haven't been configured). */
export function schedulingFor(shopId) {
  return { ...DEFAULT, shopId, ...(SCHEDULING[shopId] ?? {}) };
}
