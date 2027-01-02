import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { guardTools, guardDashboard, INTERNAL_TOKEN, BOOKING_PAGE_LIMITS, UNKNOWN_TEXT_LIMIT } from "../services/api-auth.js";
import { resetLimits } from "../services/rate-limit.js";

const SITE = "https://www.purevisionhtx.com";
const realWarn = console.warn;
let server, base;

before(async () => {
  const app = express();
  app.use("/tools", guardTools, (req, res) => res.json({ ok: true }));
  app.use("/api/leads", guardDashboard, (req, res) => res.json({ staff: req.staff }));
  await new Promise(resolve => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  console.warn = realWarn;
  delete process.env.API_AUTH_ENFORCE;
});

beforeEach(() => {
  resetLimits();
  console.warn = () => {};
  process.env.MANUAL_ENTRY_SECRET = "admin-test";
  process.env.API_AUTH_ENFORCE = "1";
});

const call = async (path, headers = {}) => (await fetch(base + path, { method: "POST", headers })).status;
const admin = { "x-admin-secret": "admin-test" };
const TOOLS = ["get-availability", "get-epoxy-availability", "book-appointment", "cancel-appointment",
  "book-estimate", "send-deposit", "create-deposit-link", "check-deposit-status", "schedule-followup"];

describe("tool routes", () => {
  it("are closed to unknown callers", async () => {
    for (const t of TOOLS) assert.equal(await call(`/tools/${t}`), 401, t);
    assert.equal(await call("/tools/send-deposit", { "x-internal-token": "guess", "x-admin-secret": "guess" }), 401);
  });

  it("are open to the agent and the dashboard's server", async () => {
    for (const t of TOOLS) {
      assert.equal(await call(`/tools/${t}`, { "x-internal-token": INTERNAL_TOKEN }), 200, t);
      assert.equal(await call(`/tools/${t}`, admin), 200, t);
    }
  });

  it("give the booking page only the two it uses", async () => {
    for (const t of TOOLS) {
      const expected = t in { "get-availability": 1, "create-deposit-link": 1 } ? 200 : 401;
      assert.equal(await call(`/tools/${t}`, { origin: SITE }), expected, t);
    }
    assert.equal(await call("/tools/create-deposit-link", { origin: "https://example.com" }), 401);
  });

  it("limit one booking visitor without blocking others", async () => {
    const limit = BOOKING_PAGE_LIMITS["/create-deposit-link"];
    const as = ip => call("/tools/create-deposit-link", { origin: SITE, "x-real-ip": ip });
    for (let i = 0; i < limit; i++) await as("10.0.0.1");
    assert.equal(await as("10.0.0.1"), 429);
    assert.equal(await as("10.0.0.2"), 200);
  });

  it("only log before enforcement, but still cap deposit texts", async () => {
    delete process.env.API_AUTH_ENFORCE;
    assert.equal(await call("/tools/book-appointment"), 200);
    let last;
    for (let i = 0; i <= UNKNOWN_TEXT_LIMIT.total; i++) last = await call("/tools/send-deposit", { "x-real-ip": `10.0.1.${i}` });
    assert.equal(last, 429);
    assert.equal(await call("/tools/send-deposit", admin), 200);
  });
});

describe("dashboard data routes", () => {
  it("need the admin secret once enforced", async () => {
    assert.equal(await call("/api/leads/pure-vision-tints", { origin: "https://www.shopdesk.ai" }), 401);
    assert.equal(await call("/api/leads/pure-vision-tints", admin), 200);
    delete process.env.API_AUTH_ENFORCE;
    assert.equal(await call("/api/leads/pure-vision-tints"), 200);
  });
});
