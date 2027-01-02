import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { CLAUDE_MODEL, replyText } from "../services/claude.js";
import { runSMSAgent } from "../agents/sms-agent.js";
import { INTERNAL_TOKEN } from "../services/api-auth.js";

const lead = { id: 1, shop_id: "pure-vision", lead_name: "Test Customer", lead_phone: "+15550100000" };
const thinking = { type: "thinking", thinking: "", signature: "sig" };
const realFetch = globalThis.fetch;
const realLog = console.log;
const realError = console.error;
let claudeCalls;
let claudeReplies;
let toolCalls;

beforeEach(() => {
  claudeCalls = [];
  claudeReplies = [];
  toolCalls = [];
  console.log = console.error = () => {};
  globalThis.fetch = async (url, opts) => {
    if (!String(url).startsWith("https://api.anthropic.com/")) {
      toolCalls.push({ url: String(url), headers: opts.headers });
      return new Response(JSON.stringify({ available: true, slots: ["2:00 PM"] }));
    }
    claudeCalls.push(JSON.parse(opts.body));
    return new Response(JSON.stringify(claudeReplies.shift()));
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  console.log = realLog;
  console.error = realError;
});

describe("text agent requests", () => {
  it("sends settings the current model accepts, and reads past the thinking block", async () => {
    claudeReplies.push({ stop_reason: "end_turn", content: [thinking, { type: "text", text: "Yes we do" }] });

    const reply = await runSMSAgent([{ role: "user", content: "Do you tint Civics?" }], lead);

    assert.equal(reply, "Yes we do");
    const [sent] = claudeCalls;
    assert.equal(sent.model, CLAUDE_MODEL);
    assert.equal(sent.temperature, undefined);
    assert.equal(sent.thinking, undefined);
    assert.ok(sent.max_tokens >= 4000);
    assert.deepEqual(sent.output_config, { effort: "low" });
  });

  it("returns the thinking block and an unchanged system prompt after a tool call", async () => {
    const toolTurn = [thinking, { type: "tool_use", id: "t1", name: "get_availability", input: { date: "2027-01-02" } }];
    claudeReplies.push(
      { stop_reason: "tool_use", content: toolTurn },
      { stop_reason: "end_turn", content: [thinking, { type: "text", text: "2PM is open" }] },
    );

    const reply = await runSMSAgent([{ role: "user", content: "Saturday?" }], lead);

    assert.equal(reply, "2PM is open");
    assert.equal(claudeCalls[1].system, claudeCalls[0].system);
    assert.deepEqual(claudeCalls[1].messages[1], { role: "assistant", content: toolTurn });
    assert.equal(claudeCalls[1].messages[2].content[0].tool_use_id, "t1");
    // Tool calls stay on this server and carry the token the tool routes require
    assert.match(toolCalls[0].url, /^http:\/\/127\.0\.0\.1:\d+\/tools\/get-availability$/);
    assert.equal(toolCalls[0].headers["X-Internal-Token"], INTERNAL_TOKEN);
  });

  it("sends nothing when the reply is declined or cut off", async () => {
    for (const stop_reason of ["refusal", "max_tokens"]) {
      claudeReplies.push({ stop_reason, content: [{ type: "text", text: "Half a sen" }] });
      assert.equal(await runSMSAgent([{ role: "user", content: "hi" }], lead), null);
    }
  });

  it("finds no text in a response that only holds thinking", () => {
    assert.equal(replyText({ stop_reason: "end_turn", content: [thinking] }), null);
  });
});
