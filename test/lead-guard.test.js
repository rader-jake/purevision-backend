import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { guardLeadWebhook, resetLimits, LIMITS } from "../services/lead-guard.js";

const SITE = "https://www.purevisionhtx.com";
const realWarn = console.warn;
let server, base, texts;

before(async () => {
  const app = express();
  app.use(express.json());
  // Stands in for the real route: a booking page save is stored without a text
  app.post("/sms-only/:shopId",
    guardLeadWebhook({ acceptsAdminSecret: true, textless: req => req.body?.source === "booking_page" }),
    (req, res) => { if (req.body.source !== "booking_page") texts++; res.json({ received: true }); });
  app.post("/ghl/:shopId", guardLeadWebhook(), (req, res) => { texts++; res.json({ received: true }); });
  await new Promise(resolve => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  console.warn = realWarn;
  delete process.env.LEAD_WEBHOOK_SECRET;
});

beforeEach(() => {
  resetLimits();
  texts = 0;
  console.warn = () => {};
  process.env.MANUAL_ENTRY_SECRET = "admin-test";
  process.env.LEAD_WEBHOOK_SECRET = "hook-test";
});

const post = async (path, body = {}, headers = {}) =>
  (await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) })).status;
const booking = { source: "booking_page", phone: "+15550100000" };
const times = async (n, fn) => { const out = []; for (let i = 0; i < n; i++) out.push(await fn(i)); return out; };

describe("lead webhook secret", () => {
  it("rejects a request with no secret or the wrong one", async () => {
    assert.equal(await post("/sms-only/pure-vision-tints", { phone: "x" }), 401);
    assert.equal(await post("/ghl/pure-vision-tints", { phone: "x" }, { "x-webhook-secret": "nope" }), 401);
    assert.equal(texts, 0);
  });

  it("accepts the header, and the dashboard's admin secret only where allowed", async () => {
    assert.equal(await post("/ghl/pure-vision-tints", {}, { "x-webhook-secret": "hook-test" }), 200);
    assert.equal(await post("/sms-only/apex-window-tinting", { secret: "admin-test" }), 200);
    assert.equal(await post("/ghl/pure-vision-tints", { secret: "admin-test" }), 401);
  });

  it("lets the booking page save a lead, but never text", async () => {
    assert.equal(await post("/sms-only/pure-vision-tints", booking, { origin: SITE }), 200);
    assert.equal(await post("/sms-only/pure-vision-tints", { phone: "x" }, { origin: SITE }), 401);
    assert.equal(await post("/sms-only/pure-vision-tints", booking, { origin: "https://example.com" }), 401);
    assert.equal(await post("/sms-only/shopdesk-demo", booking, { origin: SITE }), 401);
    assert.equal(texts, 0);
  });

  it("accepts everything while no secret is set", async () => {
    delete process.env.LEAD_WEBHOOK_SECRET;
    assert.equal(await post("/ghl/pure-vision-tints"), 200);
    assert.equal(await post("/sms-only/pure-vision-tints", booking), 200);
  });
});

describe("lead webhook rate limits", () => {
  it("caps texts from unknown senders even when each claims a new address", async () => {
    delete process.env.LEAD_WEBHOOK_SECRET;
    const statuses = await times(LIMITS.texting.total + 5, i => post("/ghl/pure-vision-tints", {}, { "x-real-ip": `10.0.0.${i}` }));
    assert.equal(texts, LIMITS.texting.total);
    assert.equal(statuses.at(-1), 429);
  });

  it("limits one address without blocking other booking customers", async () => {
    const save = ip => post("/sms-only/pure-vision-tints", booking, { origin: SITE, "x-real-ip": ip });
    const first = await times(LIMITS.textless.perIp + 1, () => save("10.0.0.1"));
    assert.equal(first.at(-1), 429);
    assert.equal(await save("10.0.0.2"), 200);
  });
});
