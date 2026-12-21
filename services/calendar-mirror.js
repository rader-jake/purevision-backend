// Keeps Google Calendar in step with the appointments table (one-way: ShopDesk → Google), and can pull
// existing calendar events in once so nothing already booked is lost when we switch over.
import { gcal, buildAppointmentDescription, parseAppointmentDescription } from "./calendar.js";
import { schedulingFor } from "../config/scheduling.js";
import { zonedParts } from "./tz.js";

const CAL = () => process.env.GOOGLE_CALENDAR_ID;
const OPTS = { timeout: 15_000 };
const isGone = (e) => [404, 410].includes(e?.code) || [404, 410].includes(e?.status);

export const calendarMirror = {
  /** Creates or updates the Google event for an appointment. Returns { eventId }. */
  async sync(row) {
    const cfg = schedulingFor(row.shop_id);
    const isBlock = row.kind === "block";
    const startMs = Date.parse(row.starts_at);
    const requestBody = {
      summary: isBlock ? "🚫 Blocked — Personal" : `${cfg.eventPrefix}${row.customer_name || "Customer"}`,
      description: isBlock
        ? "Blocked from the ShopDesk dashboard"
        : buildAppointmentDescription({ vehicle: row.vehicle, service: row.service, price: row.price, phone: row.customer_phone, notes: row.notes }),
      start: { dateTime: new Date(startMs).toISOString(), timeZone: cfg.timezone },
      end: { dateTime: new Date(startMs + row.duration_min * 60_000).toISOString(), timeZone: cfg.timezone },
      extendedProperties: { private: { appointment_id: String(row.id), ...(row.lead_id ? { lead_id: String(row.lead_id) } : {}) } },
    };
    if (row.gcal_event_id) {
      try {
        const r = await gcal.events.patch({ calendarId: CAL(), eventId: row.gcal_event_id, requestBody }, OPTS);
        return { eventId: r?.data?.id ?? row.gcal_event_id };
      } catch (e) {
        if (!isGone(e)) throw e; // deleted by hand in Google: fall through and recreate it
      }
    }
    const r = await gcal.events.insert({ calendarId: CAL(), requestBody }, OPTS);
    return { eventId: r.data.id };
  },

  async remove(row) {
    if (!row.gcal_event_id) return;
    try {
      await gcal.events.delete({ calendarId: CAL(), eventId: row.gcal_event_id }, OPTS);
    } catch (e) {
      if (!isGone(e)) throw e;
    }
  },
};

/**
 * One-time (and repeatable) import of what's already on the Google calendar. Events that are already
 * in the table are skipped, so running it twice is harmless.
 */
export async function importFromGoogle(service, shopId, { daysBack = 60, daysForward = 180 } = {}) {
  const cfg = schedulingFor(shopId);
  const day = 24 * 3_600_000;
  const out = [];
  let pageToken;
  do {
    const r = await gcal.events.list({
      calendarId: CAL(), singleEvents: true, orderBy: "startTime", maxResults: 250, pageToken,
      timeMin: new Date(Date.now() - daysBack * day).toISOString(),
      timeMax: new Date(Date.now() + daysForward * day).toISOString(),
    }, OPTS);
    out.push(...(r.data.items || []));
    pageToken = r.data.nextPageToken;
  } while (pageToken);

  const items = [];
  for (const e of out) {
    if (e.status === "cancelled" || !e.start?.dateTime) continue; // all-day notes aren't appointments
    const start = new Date(e.start.dateTime);
    const p = zonedParts(start, cfg.timezone);
    const parsed = parseAppointmentDescription(e.description);
    const isBlock = (e.summary || "").includes("Blocked");
    let leadId = e.extendedProperties?.private?.lead_id ? Number(e.extendedProperties.private.lead_id) : null;
    const lead = leadId ? null : parsed.phone ? service.findLeadByPhone(shopId, parsed.phone) : null;
    leadId = leadId ?? lead?.id ?? null;
    const summary = e.summary || "";
    const name = summary.startsWith(cfg.eventPrefix) ? summary.slice(cfg.eventPrefix.length).trim()
      : summary.includes(" — ") ? summary.split(" — ").slice(1).join(" — ").trim() : summary.trim();
    items.push({
      gcalEventId: e.id, isBlock, leadId, name: isBlock ? "Blocked" : name, phone: parsed.phone || lead?.lead_phone || null,
      vehicle: parsed.vehicle, service: parsed.service, price: parsed.price, notes: parsed.notes,
      date: p.date, startTime: p.time,
      durationMin: e.end?.dateTime ? Math.round((new Date(e.end.dateTime) - start) / 60_000) : undefined,
      confirmed: lead?.call_status === "confirmed",
    });
  }
  return service.importExternal(shopId, items);
}
