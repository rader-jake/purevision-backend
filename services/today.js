// What the owner needs first thing: today's cars, what's waiting on a person, and whether the
// texting / calendar / reminder machinery is actually working.
import { failureReason } from "./sms-delivery-core.js";
import { zonedDateTime, zonedParts, addDaysStr, daysBetween } from "./tz.js";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

// A sign-off never needs an answer. A "yes" or "ok" doesn't either once the appointment is confirmed,
// but without one it may be a yes to "want me to book you?", so it still counts.
const SIGN_OFF = /^(thanks|thank you|thx|ty|see you then|see you)[.!\s]*$/i;
const ACKNOWLEDGEMENT = /^(c|confirm|confirmed|yes|y|yep|yeah|yup|ok|okay|k|sure|will do|sounds good|👍)[.!\s]*$/i;
const OPT_OUT = /^(stop|stopall|unsubscribe)[.!\s]*$/i;

// SQLite's datetime('now') format (UTC), for comparing against columns written that way.
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const fromSql = (s) => (s ? `${s.replace(" ", "T")}Z` : null);
const last10 = (p) => String(p || "").replace(/\D/g, "").slice(-10);
const named = (n) => (n && n !== "there" ? n : null);

export function buildToday({ db, appointments, shopId, cfg, now = new Date(), callbackConfigured = false, followUps = null }) {
  const t = now.getTime();
  const today = zonedParts(now, cfg.timezone).date;
  const tomorrow = addDaysStr(today, 1);

  const leadStmt = db.prepare(`SELECT id, lead_name, lead_phone, deposit_sent, deposit_paid FROM leads WHERE id = ?`);
  const withLead = (a) => {
    const lead = a.lead_id ? leadStmt.get(a.lead_id) : null;
    return { ...a, deposit_unpaid: !!lead && lead.deposit_sent === 1 && lead.deposit_paid !== 1 };
  };

  const range = appointments.listRange(shopId, addDaysStr(today, -7), tomorrow).map(withLead);
  const on = (date) => range.filter((a) => a.date === date && !a.is_block);
  const todays = on(today);

  // Open seats today: a blocked slot offers none.
  const open = cfg.slots.reduce((sum, s) => {
    const inSlot = range.filter((a) => a.date === today && a.slot_hour === s.hour);
    return sum + (inSlot.some((a) => a.is_block) ? 0 : Math.max(cfg.capacityPerSlot - inSlot.length, 0));
  }, 0);

  const dismissed = new Set(db.prepare(`SELECT item_key FROM attention_dismissals WHERE shop_id = ?`).all(shopId).map((r) => r.item_key));
  const live = (a) => a.status === "scheduled" || a.status === "confirmed";

  // ── appointments needing a person ───────────────────────────────────────
  const unconfirmed = range.filter((a) => !a.is_block && a.status === "scheduled" && (a.date === today || a.date === tomorrow) && Date.parse(a.starts_at) > t);
  const unmarked = range.filter((a) => !a.is_block && live(a) && Date.parse(a.ends_at) < t);

  // ── customers who spoke last ────────────────────────────────────────────
  const hasConfirmed = db.prepare(`
    SELECT 1 FROM appointments WHERE lead_id = ? AND kind = 'appointment' AND status = 'confirmed' AND starts_at >= ? LIMIT 1
  `);
  const waiting = db.prepare(`
    SELECT m.id AS message_id, m.body, m.created_at, l.id AS lead_id, l.lead_name, l.lead_phone, l.manual_mode
    FROM sms_messages m JOIN leads l ON l.id = m.lead_id
    WHERE l.shop_id = ? AND m.direction = 'inbound' AND m.created_at > ? AND m.created_at <= ?
      AND COALESCE(l.call_status, '') NOT IN ('opted_out', 'dead')
      AND m.id = (SELECT MAX(id) FROM sms_messages WHERE lead_id = l.id)
    ORDER BY m.created_at
  `).all(shopId, sqlTime(t - 7 * DAY), sqlTime(t - 5 * MIN)) // five minutes' grace: the AI is usually still answering
    .filter((m) => {
      const body = String(m.body || "").trim();
      if (dismissed.has(`reply:${m.message_id}`) || OPT_OUT.test(body) || SIGN_OFF.test(body)) return false;
      return !(ACKNOWLEDGEMENT.test(body) && hasConfirmed.get(m.lead_id, new Date(t).toISOString()));
    })
    .map((m) => ({
      key: `reply:${m.message_id}`, lead_id: m.lead_id, name: named(m.lead_name), phone: m.lead_phone,
      body: m.body, at: fromSql(m.created_at), manual_mode: m.manual_mode === 1,
    }));

  // ── missed calls nobody has returned ────────────────────────────────────
  const calls = db.prepare(`SELECT id, direction, status, phone, lead_id, created_at FROM voice_calls WHERE shop_id = ? AND created_at > ? ORDER BY id`)
    .all(shopId, sqlTime(t - 2 * DAY));
  const missedByPhone = new Map();
  for (const c of calls) {
    const key = last10(c.phone);
    if (c.direction === "inbound" && c.status === "missed") missedByPhone.set(key, c);
    else if (c.direction === "outbound" || c.status === "answered") missedByPhone.delete(key);
  }
  const missedCalls = [...missedByPhone.values()]
    .filter((c) => !dismissed.has(`call:${c.id}`))
    .map((c) => ({
      key: `call:${c.id}`, lead_id: c.lead_id, name: named(c.lead_id ? leadStmt.get(c.lead_id)?.lead_name : null),
      phone: c.phone, at: fromSql(c.created_at),
    }));

  // ── texts that never arrived (only the latest one to each number counts) ──
  const failedTexts = db.prepare(`
    SELECT d.* FROM sms_deliveries d JOIN leads l ON l.id = d.lead_id
    WHERE l.shop_id = ? AND d.created_at > ? AND d.status IN ('failed', 'undelivered')
      AND d.id = (SELECT MAX(id) FROM sms_deliveries WHERE lead_id = d.lead_id)
    ORDER BY d.id DESC
  `).all(shopId, new Date(t - 7 * DAY).toISOString())
    .filter((d) => !dismissed.has(`text:${d.id}`))
    .map((d) => ({
      key: `text:${d.id}`, lead_id: d.lead_id, name: named(leadStmt.get(d.lead_id)?.lead_name), phone: d.to_phone,
      body: d.body, at: d.created_at, reason: failureReason(d.error_code, d.error_message),
    }));

  // ── finished jobs, for the review and referral texts (newest visit per customer) ──
  const seen = new Set();
  const afterJob = appointments.listRange(shopId, addDaysStr(today, -14), today)
    .filter((a) => !a.is_block && a.status === "completed")
    .reverse()
    .filter((a) => {
      const key = a.lead_id ?? `appt${a.id}`;
      return seen.has(key) ? false : seen.add(key);
    })
    .map((a) => {
      const lead = a.lead_id ? db.prepare(`SELECT lead_phone, call_status FROM leads WHERE id = ?`).get(a.lead_id) : null;
      const days = daysBetween(a.date, today);
      return {
        id: a.id, lead_id: a.lead_id, name: a.customer_name, vehicle: a.vehicle, date: a.date, days_since: days,
        windows_ok: days >= (followUps?.windowsOkAfterDays ?? 3),
        phone: lead?.lead_phone || a.customer_phone || null,
        opted_out: lead?.call_status === "opted_out",
        review: appointments.lastFollowUp(a, "review"),
        referral: appointments.lastFollowUp(a, "referral"),
      };
    });

  // ── health ──────────────────────────────────────────────────────────────
  const dayStart = zonedDateTime(today, "00:00", cfg.timezone).toISOString();
  const texts = db.prepare(`
    SELECT COUNT(*) AS total,
           COALESCE(SUM(d.status IN ('failed', 'undelivered')), 0) AS failed,
           COALESCE(SUM(d.status = 'delivered'), 0) AS delivered
    FROM sms_deliveries d JOIN leads l ON l.id = d.lead_id
    WHERE l.shop_id = ? AND d.created_at >= ?
  `).get(shopId, dayStart);
  const lastText = db.prepare(`SELECT MAX(d.created_at) AS at FROM sms_deliveries d JOIN leads l ON l.id = d.lead_id WHERE l.shop_id = ?`).get(shopId).at;
  const lastReceipt = db.prepare(`SELECT MAX(receipt_at) AS at FROM sms_deliveries`).get().at;

  const unsynced = db.prepare(`SELECT COUNT(*) AS n FROM appointments WHERE shop_id = ? AND gcal_dirty = 1 AND gcal_error IS NOT NULL AND date >= ?`)
    .get(shopId, addDaysStr(today, -1)).n;

  const queue = db.prepare(`SELECT COUNT(*) AS pending, MIN(send_at) AS next FROM appointment_reminders WHERE shop_id = ? AND status = 'pending'`).get(shopId);
  const overdue = db.prepare(`SELECT COUNT(*) AS n FROM appointment_reminders WHERE shop_id = ? AND status = 'pending' AND send_at < ?`)
    .get(shopId, new Date(t - 10 * MIN).toISOString()).n;

  return {
    date: today,
    config: { slots: cfg.slots, capacityPerSlot: cfg.capacityPerSlot, durationMinutes: cfg.durationMinutes, timezone: cfg.timezone },
    summary: {
      booked: todays.length,
      capacity: todays.length + open,
      confirmed: todays.filter((a) => a.status === "confirmed" || a.status === "completed").length,
      texts_sent: texts.total - texts.failed,
      texts_delivered: texts.delivered,
      texts_failed: texts.failed,
    },
    today: todays,
    tomorrow: on(tomorrow),
    attention: { waiting, failed_texts: failedTexts, missed_calls: missedCalls, unconfirmed, unmarked },
    after_job: afterJob,
    health: {
      texting: { last_sent_at: lastText, receipts_configured: callbackConfigured, last_receipt_at: lastReceipt, failed_today: texts.failed },
      calendar: { unsynced },
      reminders: { pending: queue.pending, next_send_at: queue.next, overdue, worker_last_run: appointments.workerLastRun() },
    },
  };
}

/** Clears a "Needs you" item. Appointment items aren't dismissable: they clear by being dealt with. */
export function dismissItem(db, shopId, key) {
  if (!/^(reply|call|text):\d+$/.test(String(key))) return false;
  db.prepare(`INSERT OR IGNORE INTO attention_dismissals (shop_id, item_key) VALUES (?, ?)`).run(shopId, key);
  return true;
}
