// Delivery tracking: one row per text, updated by Twilio's status callback.

// Callbacks can arrive out of order ("sent" after "delivered"), so a status only ever moves forward.
const RANK = { queued: 1, sent: 2, delivered: 3, undelivered: 3, failed: 3 };

/** Twilio's many in-progress states collapse to the few we care about. */
export function normalizeStatus(s) {
  const v = String(s || "").toLowerCase();
  if (["accepted", "scheduled", "queued", "sending"].includes(v)) return "queued";
  if (v === "read") return "delivered";
  return RANK[v] ? v : null;
}

// Plain-English reasons for the Twilio errors a shop will actually run into.
const REASONS = {
  21211: "That isn't a valid phone number",
  21610: "They replied STOP, so texts to them are blocked",
  21614: "That number can't receive texts",
  30003: "Their phone was off or unreachable",
  30004: "Their number is blocking our texts",
  30005: "That number doesn't exist",
  30006: "Landline or carrier that can't receive texts",
  30007: "The carrier filtered it as spam",
  30008: "The carrier didn't deliver it (no reason given)",
  30034: "The carrier blocked it: sending number isn't registered for business texting",
};

export function failureReason(code, message) {
  return REASONS[code] || message || (code ? `Twilio error ${code}` : "Not delivered");
}

const last10 = (p) => String(p || "").replace(/\D/g, "").slice(-10);

export function createDeliveryLog(db, { now = () => new Date() } = {}) {
  const stamp = () => now().toISOString();

  function findLead(phone, shopId) {
    const digits = last10(phone);
    if (digits.length < 10) return null;
    const rows = db.prepare(`
      SELECT id, shop_id, lead_phone FROM leads
      WHERE replace(replace(replace(replace(replace(lead_phone, ' ', ''), '-', ''), '(', ''), ')', ''), '+', '') LIKE ?
      ORDER BY id DESC
    `).all(`%${digits}`);
    return rows.find((r) => r.shop_id === shopId) ?? (shopId ? null : rows[0] ?? null);
  }

  /** Call once per send attempt, whether Twilio accepted it or not. */
  function record({ sid = null, to, body = "", shopId = null, status, errorCode = null, errorMessage = null }) {
    const lead = findLead(to, shopId);
    const at = stamp();
    db.prepare(`
      INSERT INTO sms_deliveries (sid, shop_id, lead_id, to_phone, body, status, error_code, error_message, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(sid) DO UPDATE SET
        shop_id = excluded.shop_id, lead_id = excluded.lead_id, to_phone = excluded.to_phone, body = excluded.body
    `).run(sid, shopId ?? lead?.shop_id ?? null, lead?.id ?? null, String(to), body, normalizeStatus(status) ?? "queued", errorCode, errorMessage, at, at);
  }

  /** Twilio's status callback. Returns true if it changed something. */
  function applyReceipt({ sid, status, errorCode = null, to = null }) {
    const next = normalizeStatus(status);
    if (!sid || !next) return false;
    const code = Number(errorCode) || null;
    const at = stamp();
    const row = db.prepare(`SELECT id, status FROM sms_deliveries WHERE sid = ?`).get(sid);
    if (!row) {
      // The receipt beat our own insert (or the text was sent before a restart): keep it anyway.
      record({ sid, to: to || "", status: next, errorCode: code });
      db.prepare(`UPDATE sms_deliveries SET receipt_at = ? WHERE sid = ?`).run(at, sid);
      return true;
    }
    db.prepare(`UPDATE sms_deliveries SET receipt_at = ? WHERE id = ?`).run(at, row.id);
    if (RANK[next] <= (RANK[row.status] ?? 0)) return false;
    db.prepare(`UPDATE sms_deliveries SET status = ?, error_code = COALESCE(?, error_code), updated_at = ? WHERE id = ?`)
      .run(next, code, at, row.id);
    return true;
  }

  return { record, applyReceipt };
}
