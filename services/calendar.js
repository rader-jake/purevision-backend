import { google } from "googleapis";
import { locationForDate } from "./locations.js";
// ─── GOOGLE CALENDAR CLIENT ───────────────────────────────────────────────────
export const googleAuth = new google.auth.JWT({
  email:  process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
  key:    process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, "\n"),
  scopes: ["https://www.googleapis.com/auth/calendar"],
});

export const gcal = google.calendar({ version: "v3", auth: googleAuth });

// ─── APPOINTMENT SLOTS ────────────────────────────────────────────────────────
export const APPOINTMENT_SLOTS = [
  { label: "9AM",  hour: 9  },
  { label: "11AM", hour: 11 },
  { label: "1PM",  hour: 13 },
  { label: "3PM",  hour: 15 },
  { label: "5PM",  hour: 17 },
];


// ─── UTILITIES ────────────────────────────────────────────────────────────────
export function getCentralDateString(date) {
  return date.toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
}

export function getCentralHour(date) {
  return parseInt(
    date.toLocaleString("en-US", {
      hour:     "numeric",
      hour12:   false,
      timeZone: "America/Chicago",
    })
  );
}

// Sending window is 8 AM – 8 PM in the shop's timezone (Central unless a shop says otherwise).
export function isWithinSendingWindow(tz = "America/Chicago") {
  const hour = parseInt(
    new Date().toLocaleString("en-US", { hour: "numeric", hour12: false, timeZone: tz })
  ) % 24;
  return hour >= 8 && hour < 20;
}

export function minutesUntil8AM(tz = "America/Chicago") {
  const now = new Date();
  const local = new Date(now.toLocaleString('en-US', { timeZone: tz }));
  const next8AM = new Date(local);
  next8AM.setHours(8, 0, 0, 0);
  if (local.getHours() >= 8 && local.getHours() < 20) return 0;
  if (local.getHours() >= 20) next8AM.setDate(next8AM.getDate() + 1);
  return Math.ceil((next8AM - local) / 60000);
}

export async function bookGoogleCalendarEvent(lead) {
  const appointmentDate = parseCentral(lead.booked_at);

  if (isNaN(appointmentDate.getTime())) {
    throw new Error(`Could not parse appointment time: ${lead.booked_at}`);
  }
  const name    = lead.lead_name    || lead.name    || "Customer";
  const vehicle = lead.lead_vehicle || lead.vehicle || "Vehicle";
  const special = lead.lead_special || lead.special || "Tint Special";
  const phone   = lead.lead_phone   || lead.phone   || "";

  const endDate = new Date(appointmentDate.getTime() + 2 * 60 * 60 * 1000);

  const event = await gcal.events.insert({
    calendarId: process.env.GOOGLE_CALENDAR_ID,
    requestBody: {
      summary:     `Tint Appointment — ${name}`,
      description: `Vehicle: ${vehicle}\nSpecial: ${special}\nPhone: ${phone}`,
      start: { dateTime: appointmentDate.toISOString(), timeZone: "America/Chicago" },
      end:   { dateTime: endDate.toISOString(),         timeZone: "America/Chicago" },
    },
  });

  console.log(`[Calendar] Event created: ${event.data.htmlLink}`);
  return event.data;
}

// ─── DST-AWARE CENTRAL TIME HELPERS ───────────────────────────────────────────
// Turns a Central wall-clock date + hour into a real Date. The older routes
// hardcode "-05:00" (CDT), which is an hour off once DST ends — use this for
// anything new.
export function centralToDate(dateStr, hour = 0) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const wanted = Date.UTC(y, m - 1, d, hour);
  let guess = wanted;
  for (let i = 0; i < 2; i++) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Chicago", hourCycle: "h23",
      year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
    }).formatToParts(new Date(guess)).reduce((o, p) => (o[p.type] = Number(p.value), o), {});
    const shown = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    guess += wanted - shown;
  }
  return new Date(guess);
}

// ─── APPOINTMENT DESCRIPTION FORMAT ───────────────────────────────────────────
// "Vehicle: …\nService: …\nPrice: …\nPhone: …\nNotes: …" (Notes is last, may span lines).
// Events made by the AI booking flow use "Special:" instead of "Service:".
export function buildAppointmentDescription({ vehicle, service, price, phone, notes }) {
  return `Vehicle: ${vehicle || ""}\nService: ${service || ""}\nPrice: ${price || ""}\nPhone: ${phone || ""}\nNotes: ${notes || ""}`;
}

export function parseAppointmentDescription(description) {
  const out = { vehicle: "", service: "", price: "", phone: "", notes: "" };
  const lines = String(description || "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(Vehicle|Service|Special|Price|Phone|Notes):\s?(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    if (key === "notes") {
      out.notes = [m[2], ...lines.slice(i + 1)].join("\n").trim();
      break;
    }
    out[key === "special" ? "service" : key] = m[2].trim();
  }
  return out;
}

// Parses "YYYY-MM-DD HH:MM" (or with a "T") as Central wall-clock time, DST-safe.
// Strings that already carry an offset or "Z" are respected as-is.
// (Replaces the old `... + ":00-05:00"` pattern, which is an hour off after DST ends.)
export function parseCentral(str) {
  const s = String(str || "").trim();
  if (s.includes("T") && /([zZ]|[+-]\d{2}:?\d{2})$/.test(s)) return new Date(s);
  const m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})/);
  if (!m) return new Date(NaN);
  return new Date(centralToDate(m[1], Number(m[2])).getTime() + Number(m[3]) * 60000);
}

// Midnight-to-midnight bounds of a Central calendar day (handles 23h/25h DST days).
export function centralDayRange(dateStr) {
  const [y, mo, d] = dateStr.split("-").map(Number);
  const next = new Date(Date.UTC(y, mo - 1, d + 1)).toISOString().slice(0, 10);
  return { start: centralToDate(dateStr, 0), end: new Date(centralToDate(next, 0).getTime() - 1000) };
}

// Bookable slots for a Central calendar date (differs by location; [] on closed days).
export function slotsForDate(dateStr) {
  return locationForDate(dateStr)?.slots ?? [];
}
