import express from "express";
import crypto from "node:crypto";
import { db } from "../db/connection.js";
import { SHOP_CONFIGS } from "../config/shops.js";
import { sendSMS, sendSMSWithPhoto } from "../services/sms.js";
import { cancelAllJobsForLead } from "../workers/follow-ups.js";
import { triggerRetellCall } from "./retell.js";
import { referrals, safeReferral } from "../services/referrals.js";

const router = express.Router();

// ─── ROUTE: LOG A CALL ───────────────────────────────────────────────────────
router.post('/admin/log-call', (req, res) => {
  const { secret, lead_id, shop_id, lead_name, lead_phone, outcome, notes } = req.body;
  if (secret !== process.env.MANUAL_ENTRY_SECRET) return res.status(403).json({ error: 'Unauthorized' });

  db.prepare(`
    INSERT INTO call_logs (lead_id, shop_id, lead_name, lead_phone, outcome, notes)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(lead_id, shop_id, lead_name, lead_phone, outcome, notes || '');

  console.log(`[Call Log] ${lead_name} — ${outcome}`);
  res.json({ success: true });
});

router.post('/admin/delete-call-logs', (req, res) => {
  const { secret, phone } = req.body;
  if (secret !== process.env.MANUAL_ENTRY_SECRET) return res.status(403).json({ error: 'Unauthorized' });

  if (phone) {
    const result = db.prepare(`DELETE FROM call_logs WHERE lead_phone = ?`).run(phone);
    return res.json({ success: true, deleted: result.changes });
  } else {
    return res.status(400).json({ error: 'Provide phone number' });
  }
});

// ─── ROUTE: TRIGGER ALL PENDING LEADS ────────────────────────────────────────
router.post("/admin/trigger-pending", async (req, res) => {
  const { secret } = req.body;
  if (secret !== process.env.MANUAL_ENTRY_SECRET) {
    return res.status(403).json({ error: "Unauthorized" });
  }
  const pendingLeads = db.prepare(`
    SELECT * FROM leads
    WHERE call_status = 'pending'
    AND lead_phone NOT LIKE '%{%'
    AND length(lead_phone) >= 12
    ORDER BY created_at DESC
  `).all();
  console.log(`[Admin] Triggering ${pendingLeads.length} pending leads`);
  res.status(200).json({
    message: `Triggering ${pendingLeads.length} leads`,
    leads: pendingLeads.map(l => ({ id: l.id, name: l.lead_name, phone: l.lead_phone })),
  });
  const shop = SHOP_CONFIGS["pure-vision-tints"];
  for (let i = 0; i < pendingLeads.length; i++) {
    const lead = pendingLeads[i];
    if (i > 0) await new Promise(resolve => setTimeout(resolve, 3 * 60 * 1000));
    try {
      const callResult = await triggerRetellCall({
        leadName:    lead.lead_name,
        leadPhone:   lead.lead_phone,
        leadVehicle: lead.lead_vehicle,
        leadSpecial: lead.lead_special,
      }, shop);
      db.prepare(`UPDATE leads SET call_id = ?, call_status = 'calling' WHERE id = ?`)
        .run(callResult.call_id, lead.id);
      console.log(`[Admin] Called ${lead.lead_name} (${lead.lead_phone}) — ${i + 1}/${pendingLeads.length}`);
    } catch (err) {
      console.error(`[Admin] Failed to call ${lead.lead_name}:`, err.message);
    }
  }
});

// ─── ROUTE: TOGGLE MANUAL MODE ───────────────────────────────────────────────
router.post('/admin/toggle-manual-mode', (req, res) => {
  const { secret, lead_id, manual_mode } = req.body;
  if (secret !== process.env.MANUAL_ENTRY_SECRET) {
    return res.status(403).json({ error: 'Unauthorized' });
  }
  const lead = db.prepare(`SELECT * FROM leads WHERE id = ?`).get(lead_id);
  if (!lead) return res.status(404).json({ error: 'Lead not found' });

  db.prepare(`UPDATE leads SET manual_mode = ? WHERE id = ?`).run(manual_mode ? 1 : 0, lead_id);
  console.log(`[Admin] Lead ${lead_id} manual_mode set to ${manual_mode}`);
  res.json({ success: true, manual_mode: manual_mode ? 1 : 0 });
});




// ─── CALENDAR (the schedule itself lives in routes/appointments.js) ──────────
const JORDY_SHOP = 'pure-vision-tints';

// ─── ROUTE: SEARCH LEADS (customer picker) ───────────────────────────────────
router.get('/admin/search-leads', (req, res) => {
  const { secret, q } = req.query;
  if (secret !== process.env.MANUAL_ENTRY_SECRET) return res.status(403).json({ error: 'Unauthorized' });

  const term = String(q || '').trim();
  if (!term) return res.json({ leads: [] });

  // Escape LIKE wildcards so "50%" or "_" in a search behaves literally.
  const like = `%${term.replace(/[\\%_]/g, '\\$&')}%`;
  const digits = term.replace(/\D/g, '');
  const phoneLike = digits.length >= 3 ? `%${digits}%` : like;

  const leads = db.prepare(`
    SELECT id, lead_name, lead_phone, lead_vehicle, lead_special, call_status, booked_at, created_at
    FROM leads
    WHERE shop_id = ?
      AND (lead_name LIKE ? ESCAPE '\\' OR lead_phone LIKE ? ESCAPE '\\')
    ORDER BY created_at DESC
    LIMIT 10
  `).all(JORDY_SHOP, like, phoneLike);

  res.json({ leads });
});


// ─── INTERNAL NOTES (appointments + Call Mode) ───────────────────────────────
// created_at is stored as UTC "YYYY-MM-DD HH:MM:SS"; hand it to the browser as ISO.
const shapeNote = (n) => ({ ...n, created_at: n.created_at.replace(' ', 'T') + 'Z' });

router.get('/admin/notes', (req, res) => {
  const { secret, lead_id, event_id } = req.query;
  if (secret !== process.env.MANUAL_ENTRY_SECRET) return res.status(403).json({ error: 'Unauthorized' });
  if (!lead_id && !event_id) return res.status(400).json({ error: 'lead_id or event_id required' });

  // A customer's notes follow them across appointments and Call Mode
  const notes = db.prepare(`
    SELECT id, lead_id, event_id, body, author, source, created_at
    FROM lead_notes
    WHERE shop_id = ? AND (lead_id = ? OR event_id = ?)
    ORDER BY id DESC
  `).all(JORDY_SHOP, lead_id ? Number(lead_id) : null, event_id || null);

  res.json({ notes: notes.map(shapeNote) });
});

router.post('/admin/add-note', (req, res) => {
  const { secret, lead_id, event_id, body, author, source } = req.body;
  if (secret !== process.env.MANUAL_ENTRY_SECRET) return res.status(403).json({ error: 'Unauthorized' });

  const text = String(body || '').trim();
  if (!text) return res.status(400).json({ error: 'Note is empty' });
  if (text.length > 2000) return res.status(400).json({ error: 'Note is too long (2000 characters max)' });
  if (!lead_id && !event_id) return res.status(400).json({ error: 'lead_id or event_id required' });
  if (lead_id && !db.prepare(`SELECT 1 FROM leads WHERE id = ? AND shop_id = ?`).get(lead_id, JORDY_SHOP)) {
    return res.status(404).json({ error: 'Lead not found' });
  }

  const info = db.prepare(`
    INSERT INTO lead_notes (shop_id, lead_id, event_id, body, author, source)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(JORDY_SHOP, lead_id ? Number(lead_id) : null, event_id || null, text,
         String(author || 'Staff').slice(0, 60), source === 'call' ? 'call' : 'appointment');

  const note = db.prepare(`SELECT id, lead_id, event_id, body, author, source, created_at FROM lead_notes WHERE id = ?`).get(info.lastInsertRowid);
  console.log(`[Notes] Added note ${note.id} (lead ${lead_id ?? '-'}, event ${event_id ?? '-'})`);
  res.json({ success: true, note: shapeNote(note) });
});

router.post('/admin/delete-note', (req, res) => {
  const { secret, note_id } = req.body;
  if (secret !== process.env.MANUAL_ENTRY_SECRET) return res.status(403).json({ error: 'Unauthorized' });

  const result = db.prepare(`DELETE FROM lead_notes WHERE id = ? AND shop_id = ?`).run(note_id, JORDY_SHOP);
  if (!result.changes) return res.status(404).json({ error: 'Note not found' });
  res.json({ success: true });
});

// CALENDAR INTEGRATION FOR JORDY ^^^

// ─── ROUTE: SEND MANUAL MESSAGE ───────────────────────────────────────────────
router.post('/admin/send-message', async (req, res) => {
  const { secret, lead_id, message } = req.body;
  if (secret !== process.env.MANUAL_ENTRY_SECRET) {
    return res.status(403).json({ error: 'Unauthorized' });
  }
  if (!message?.trim()) {
    return res.status(400).json({ error: 'Message required' });
  }
  const lead = db.prepare(`SELECT * FROM leads WHERE id = ?`).get(lead_id);
  if (!lead) return res.status(404).json({ error: 'Lead not found' });

  const result = await sendSMS(lead.lead_phone, message, lead.shop_id);
  if (result?.success !== false) {
    db.prepare(`INSERT INTO sms_messages (lead_id, direction, body) VALUES (?, ?, ?)`)
      .run(lead_id, 'outbound', message);
    console.log(`[Admin] Manual message sent to ${lead.lead_name}: "${message}"`);
    return res.json({ success: true });
  }
  res.status(500).json({ error: 'SMS send failed' });
});

// ─── ROUTE: SEND A PHOTO (MMS) ────────────────────────────────────────────────
// Body: { secret, lead_id, image (base64, no data: prefix), caption? }. The image is stored so
// Twilio can fetch it from /media/:id, then sent as MMS and logged in the conversation as "[MEDIA: id]".
const MAX_PHOTO_BYTES = 5 * 1024 * 1024; // Twilio's MMS limit

function sniffImageType(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 4 && buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return 'image/png';
  if (buf.length > 4 && buf.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  return null;
}

router.post('/admin/send-photo', async (req, res) => {
  const { secret, lead_id, image, caption } = req.body;
  if (secret !== process.env.MANUAL_ENTRY_SECRET) {
    return res.status(403).json({ error: 'Unauthorized' });
  }
  if (typeof image !== 'string' || !image) {
    return res.status(400).json({ error: 'Photo required' });
  }
  const lead = db.prepare(`SELECT * FROM leads WHERE id = ?`).get(lead_id);
  if (!lead) return res.status(404).json({ error: 'Lead not found' });

  const data = Buffer.from(image.replace(/^data:[^,]*,/, ''), 'base64');
  if (!data.length) return res.status(400).json({ error: 'Photo required' });
  if (data.length > MAX_PHOTO_BYTES) return res.status(413).json({ error: 'Photo is too large (5MB max)' });
  const mime = sniffImageType(data);
  if (!mime) return res.status(400).json({ error: 'Only JPEG, PNG or GIF photos can be sent' });

  const id = crypto.randomBytes(12).toString('hex');
  db.prepare(`INSERT INTO media (id, mime, data) VALUES (?, ?, ?)`).run(id, mime, data);

  const base = (process.env.PUBLIC_BASE_URL
    || `https://${String(req.headers['x-forwarded-host'] || req.headers.host).split(',')[0].trim()}`).replace(/\/$/, '');
  const text = typeof caption === 'string' ? caption.trim() : '';

  const result = await sendSMSWithPhoto(lead.lead_phone, text, `${base}/media/${id}`, lead.shop_id);
  if (!result?.success) {
    db.prepare(`DELETE FROM media WHERE id = ?`).run(id);
    return res.status(500).json({ error: result?.error || 'Photo failed to send' });
  }

  db.prepare(`INSERT INTO sms_messages (lead_id, direction, body) VALUES (?, ?, ?)`)
    .run(lead_id, 'outbound', `${text ? text + '\n' : ''}[MEDIA: ${id}]`);
  console.log(`[Admin] Photo sent to ${lead.lead_name} (${Math.round(data.length / 1024)}KB)`);
  res.json({ success: true, media_id: id });
});

// Public: Twilio (and the dashboard) fetch sent photos here. The 96-bit random id is the access control.
router.get('/media/:id', (req, res) => {
  if (!/^[a-f0-9]{24}$/.test(req.params.id)) return res.status(404).end();
  const row = db.prepare(`SELECT mime, data FROM media WHERE id = ?`).get(req.params.id);
  if (!row) return res.status(404).end();
  res.set({
    'Content-Type': row.mime,
    'Cache-Control': 'public, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
  });
  res.send(row.data);
});

// ─── ROUTE: UPDATE LEAD STATUS ────────────────────────────────────────────────
router.post('/admin/update-lead-status', (req, res) => {
  const { secret, lead_id, status } = req.body;
  if (secret !== process.env.MANUAL_ENTRY_SECRET) {
    return res.status(403).json({ error: 'Unauthorized' });
  }
  const validStatuses = ['pending', 'booked', 'confirmed', 'dead', 'mia', 'opted_out', 'sms_fallback', 'completed', 'calling', 'claimed'];
  if (!validStatuses.includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }
  // A referred customer's job only counts as successful with the amount they paid, which this
  // route doesn't take — send staff to the "complete" flow instead of silently losing the referral.
  if (status === 'completed') {
    const pending = safeReferral('lookup', () => {
      const lead = db.prepare(`SELECT shop_id, lead_phone FROM leads WHERE id = ?`).get(lead_id);
      const ref = lead && referrals.activeReferralFor(lead.shop_id, { leadId: Number(lead_id), phone: lead.lead_phone });
      return ref?.status === 'pending';
    });
    if (pending) return res.status(409).json({ error: 'This customer was referred — mark them completed with the amount they paid so the referral counts.', amount_required: true });
  }
  db.prepare(`UPDATE leads SET call_status = ? WHERE id = ?`).run(status, lead_id);
  // If killing a lead, cancel all their pending jobs
  if (status === 'dead' || status === 'opted_out' || status === 'claimed') {
    cancelAllJobsForLead(lead_id);
  }
  console.log(`[Admin] Lead ${lead_id} status updated to ${status}`);
  res.json({ success: true });
});

// ─── ROUTE: DELETE TEST LEADS ─────────────────────────────────────────────────
router.post('/admin/delete-test-leads', (req, res) => {
  const { secret, phone } = req.body;
  if (secret !== process.env.MANUAL_ENTRY_SECRET) {
    return res.status(403).json({ error: 'Unauthorized' });
  }
  if (phone) {
    const lead = db.prepare(`SELECT id FROM leads WHERE lead_phone = ?`).get(phone);
    if (lead) {
      db.prepare(`DELETE FROM sms_messages WHERE lead_id = ?`).run(lead.id);
      db.prepare(`DELETE FROM scheduled_jobs WHERE lead_id = ?`).run(lead.id);
      db.prepare(`DELETE FROM leads WHERE id = ?`).run(lead.id);
      return res.json({ success: true, deleted: phone });
    }
    return res.json({ success: false, message: 'Lead not found' });
  }
  return res.status(400).json({ error: 'Phone number required' });
});

// ─── ROUTE: DEDUPLICATE LEADS ─────────────────────────────────────────────────
router.post('/admin/deduplicate-leads', (req, res) => {
  const { secret } = req.body;
  if (secret !== process.env.MANUAL_ENTRY_SECRET) {
    return res.status(403).json({ error: 'Unauthorized' });
  }
  const duplicates = db.prepare(`
    SELECT id FROM leads
    WHERE id NOT IN (
      SELECT MAX(id) FROM leads
      GROUP BY shop_id, replace(replace(replace(lead_phone, '+', ''), '-', ''), ' ', '')
    )
  `).all();
  let deleted = 0;
  for (const row of duplicates) {
    db.prepare(`DELETE FROM sms_messages WHERE lead_id = ?`).run(row.id);
    db.prepare(`DELETE FROM scheduled_jobs WHERE lead_id = ?`).run(row.id);
    db.prepare(`DELETE FROM leads WHERE id = ?`).run(row.id);
    deleted++;
  }
  res.json({ success: true, deleted });
});

// DELETE ALL PENDING JOBS (ADMIN) vvv 

router.post('/admin/cancel-all-pending', (req, res) => {
  const { secret } = req.body;
  if (secret !== process.env.MANUAL_ENTRY_SECRET) return res.status(403).json({ error: 'Unauthorized' });

  const result = db.prepare(`
    UPDATE scheduled_jobs SET status = 'cancelled' 
    WHERE status = 'pending'
  `).run();

  console.log(`[Admin] Cancelled ALL ${result.changes} pending jobs`);
  res.json({ success: true, cancelled: result.changes });
});

// ─── ROUTE: SEND MESSAGE WITH CLICKABLE LINK ATTACHMENT ──────────────────────
router.post('/admin/send-message-with-link', async (req, res) => {
  const { secret, lead_id, message, attachment_url } = req.body;
  if (secret !== process.env.MANUAL_ENTRY_SECRET) return res.status(403).json({ error: 'Unauthorized' });

  const lead = db.prepare(`SELECT * FROM leads WHERE id = ?`).get(lead_id);
  if (!lead) return res.status(404).json({ error: 'Lead not found' });

  try {
    // Phones make a plain URL in the body tappable, so no attachment is needed
    const fullMessage = attachment_url ? `${message}\n${attachment_url}` : message;
    const result = await sendSMS(lead.lead_phone, fullMessage, lead.shop_id);
    console.log('[SMS Link] Sent:', result?.success !== false ? 'ok' : result.error);

    if (result?.success !== false) {
      db.prepare(`INSERT INTO sms_messages (lead_id, direction, body) VALUES (?, ?, ?)`)
        .run(lead_id, 'outbound', fullMessage);
      return res.json({ success: true });
    }

    res.status(500).json({ error: result.error || 'SMS send failed' });
  } catch(e) {
    console.error('[SMS Link] Failed:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ─── ROUTE: DELETE OUTREACH LEAD ─────────────────────────────────────────────
router.post('/admin/delete-outreach-lead', (req, res) => {
  const { secret, id } = req.body;
  if (secret !== process.env.MANUAL_ENTRY_SECRET) {
    return res.status(403).json({ error: 'Unauthorized' });
  }
  if (id) {
    db.prepare('DELETE FROM outreach_leads WHERE id = ?').run(id);
    return res.json({ success: true, deleted: id });
  }
  db.prepare('DELETE FROM outreach_leads').run();
  return res.json({ success: true, deleted: 'all' });
});

// ─── ROUTE: RESET SMS ─────────────────────────────────────────────────────────
router.post('/admin/reset-sms', (req, res) => {
  const { secret, phone } = req.body;
  if (secret !== process.env.MANUAL_ENTRY_SECRET) {
    return res.status(403).json({ error: 'Unauthorized' });
  }
  const lead = db.prepare(`SELECT id FROM leads WHERE lead_phone = ?`).get(phone);
  if (!lead) return res.json({ success: false, message: 'Lead not found' });
  db.prepare(`DELETE FROM sms_messages WHERE lead_id = ?`).run(lead.id);
  db.prepare(`DELETE FROM scheduled_jobs WHERE lead_id = ? AND status = 'pending'`).run(lead.id);
  res.json({ success: true });
});

// ─── ROUTE: VIEW SCHEDULED JOBS (debug) ──────────────────────────────────────
router.get('/admin/jobs', (req, res) => {
  const { secret } = req.query;
  if (secret !== process.env.MANUAL_ENTRY_SECRET) {
    return res.status(403).json({ error: 'Unauthorized' });
  }
  const jobs = db.prepare(`
    SELECT j.*, l.lead_name, l.lead_phone, l.call_status
    FROM scheduled_jobs j
    LEFT JOIN leads l ON j.lead_id = l.id
    WHERE j.status = 'pending'
    ORDER BY j.send_at ASC
    LIMIT 50
  `).all();
  res.json({ pending_jobs: jobs.length, jobs });
});

// ─── ROUTE: GET REVIVABLE LEADS ──────────────────────────────────────────────
router.get('/admin/revivable-leads', (req, res) => {
  const { secret } = req.query;
  if (secret !== process.env.MANUAL_ENTRY_SECRET) return res.status(403).json({ error: 'Unauthorized' });

  const leads = db.prepare(`
    SELECT l.*, 
      (SELECT body FROM sms_messages WHERE lead_id = l.id AND direction = 'inbound' ORDER BY created_at DESC LIMIT 1) as last_inbound,
      (SELECT body FROM sms_messages WHERE lead_id = l.id AND direction = 'outbound' ORDER BY created_at DESC LIMIT 1) as last_outbound,
      (SELECT COUNT(*) FROM sms_messages WHERE lead_id = l.id) as msg_count
    FROM leads l
    WHERE l.shop_id = 'pure-vision-tints'
    AND l.call_status IN ('dead', 'mia')
    AND l.created_at > datetime('now', '-30 days')
    ORDER BY l.created_at DESC
  `).all();

  res.json(leads);
});

// ─── ROUTE: SEND DISCOUNT TO SPECIFIC LEAD ───────────────────────────────────
router.post('/admin/send-discount', async (req, res) => {
  const { secret, lead_id, message } = req.body;
  if (secret !== process.env.MANUAL_ENTRY_SECRET) return res.status(403).json({ error: 'Unauthorized' });

  const lead = db.prepare(`SELECT * FROM leads WHERE id = ?`).get(lead_id);
  if (!lead) return res.status(404).json({ error: 'Lead not found' });

  await sendSMS(lead.lead_phone, message, lead.shop_id);

  db.prepare(`INSERT INTO sms_messages (lead_id, direction, body) VALUES (?, ?, ?)`)
    .run(lead.id, 'outbound', message);

  // Reactivate so AI handles their reply
  db.prepare(`UPDATE leads SET call_status = 'pending' WHERE id = ?`)
    .run(lead.id);

  console.log(`[Revive] Discount sent to ${lead.lead_name} (${lead.lead_phone})`);
  res.json({ success: true });
});

export default router;
