import { buildSMSSystemPrompt, SPLIT_TAG } from "./prompts/index.js";
import { createMessage, replyText } from "../services/claude.js";
import { INTERNAL_TOKEN } from "../services/api-auth.js";

// ─── SMS TOOLS ────────────────────────────────────────────────────────────────
const smsTools = [
  {
    name: "get_availability",
    description: "Check available appointment slots for a given date. Only use this after the customer has said they want to schedule or has named a day or timeframe. Never use it to open the scheduling conversation or to suggest a time they haven't asked about.",
    input_schema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Date in YYYY-MM-DD format" }
      },
      required: ["date"]
    }
  },
  {
    name: "book_appointment",
    description: "Book an appointment for the lead",
    input_schema: {
      type: "object",
      properties: {
        lead_name:        { type: "string" },
        lead_phone:       { type: "string" },
        lead_vehicle:     { type: "string" },
        lead_special:     { type: "string" },
        appointment_time: { type: "string", description: "Format: YYYY-MM-DD HH:mm" }
      },
      required: ["lead_name", "lead_phone", "lead_vehicle", "lead_special", "appointment_time"]
    }
  }
];

// ─── SMS TOOL ─────────────────────────────────────────────────────────────────
export function getSMSTools(lead) {
  if (lead.shop_id === 'southwest-epoxy') {
    return [
      {
        name: "get_epoxy_availability",
        description: "Check available estimate slots for a given date",
        input_schema: {
          type: "object",
          properties: {
            date: { type: "string", description: "Date in YYYY-MM-DD format" }
          },
          required: ["date"]
        }
      },
      {
        name: "book_estimate",
        description: "Book a free in-home estimate for the lead",
        input_schema: {
          type: "object",
          properties: {
            lead_name:        { type: "string" },
            lead_phone:       { type: "string" },
            lead_address:     { type: "string", description: "Full address where estimate will take place" },
            project_type:     { type: "string" },
            appointment_time: { type: "string", description: "Format: YYYY-MM-DD HH:mm" }
          },
          required: ["lead_name", "lead_phone", "lead_address", "appointment_time"]
        }
      }
    ];
  }
  if (lead.shop_id === 'backyard-fun-pools') {
    return []; // No calendar tools for demo — just conversation
  }
  if (lead.shop_id === 'apex-window-tinting') {
    return []; // No calendar tools for demo — just conversation
  }
  if (lead.shop_id === 'pro-auto-designs') {
    return []; // No calendar tools for demo — just conversation
  }
  if (lead.shop_id === 'integrity-claims') {
    return []; // Conversation only — an adjuster confirms inspections personally
  }

  if (lead.shop_id === 'shopdesk-demo') {
    return []; // No tools for demo agent
  }
    return [
      ...smsTools,
      {
        name: "send_deposit",
        description: "Send a $20 Square deposit link to the customer to lock in their appointment and qualify for the special",
        input_schema: {
          type: "object",
          properties: {
            lead_name:  { type: "string" },
            lead_phone: { type: "string" },
          },
          required: ["lead_name", "lead_phone"]
        }
      },
      {
        name: "check_deposit_status",
        description: "Check if the customer has completed their deposit payment",
        input_schema: {
          type: "object",
          properties: {
            lead_phone: { type: "string" },
          },
          required: ["lead_phone"]
        }
      },
      {
        name: "cancel_appointment",
        description: "Cancel the customer's upcoming appointment. Only use this after they have clearly said they want to cancel (not just move it to another time; moving is done with book_appointment).",
        input_schema: {
          type: "object",
          properties: {
            lead_phone: { type: "string" },
          },
          required: ["lead_phone"]
        }
      },
      {
        name: "schedule_followup",
        description: "Schedule a custom follow-up text to be sent at a specific future time, for when the lead asks to be followed up with later (e.g. 'text me next week', 'check back in a few days')",
        input_schema: {
          type: "object",
          properties: {
            lead_phone: { type: "string" },
            send_at:    { type: "string", description: "Format: YYYY-MM-DD HH:mm — when to send the follow-up" },
            message:    { type: "string", description: "The custom follow-up message to send" }
          },
          required: ["lead_phone", "send_at"]
        }
      }
    ];
}

// ─── SMS AGENT LOOP ───────────────────────────────────────────────────────────
// Anything written before a tool call may come back hidden, so the whole answer belongs in the final reply.
const TOOL_REPLY_RULE = `

USING TOOLS
- When you use a tool, don't write anything to the customer first. Only the reply you write after the tool result is sure to reach them, so answer everything they asked there.`;

function sanitizeMessages(messages) {
  const cleaned = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      const hasToolUse = msg.content.some(b => b.type === 'tool_use');
      if (hasToolUse) {
        const next = messages[i + 1];
        const nextHasToolResult = next?.role === 'user' &&
          Array.isArray(next?.content) &&
          next.content.some(b => b.type === 'tool_result');
        if (!nextHasToolResult) {
          console.log('[SMS Agent] Skipping orphaned tool_use block');
          i++;
          continue;
        }
      }
    }
    cleaned.push(msg);
  }
  return cleaned;
}

export async function runSMSAgent(messages, lead) {
  let currentMessages = sanitizeMessages([...messages]);
  const tools = getSMSTools(lead);
  // Text Claude writes alongside a tool call ("No problem — the deposit locks the price…") is
  // part of the answer, so keep it and send it ahead of the final text as its own text message.
  const leadInText = [];
  // Built once: the API rejects a tool loop if the system prompt changes partway through.
  const system = buildSMSSystemPrompt(lead) + (tools.length > 0 ? TOOL_REPLY_RULE : '');

  while (true) {
    const requestBody = { system, messages: currentMessages };
    if (tools.length > 0) requestBody.tools = tools;

    const aiData = await createMessage(requestBody);
    console.log('[SMS Agent] Claude response:', JSON.stringify(aiData, null, 2));

    if (aiData.type === 'error') {
      console.error('[SMS Agent] Claude API error:', aiData.error?.message);
      return null;
    }

    const { content, stop_reason } = aiData;

    if (stop_reason === 'tool_use') {
      const endpointMap = {
        'get_availability':       'get-availability',
        'book_appointment':       'book-appointment',
        'get_epoxy_availability': 'get-epoxy-availability',
        'book_estimate':          'book-estimate',
        'send_deposit':           'send-deposit',
        'check_deposit_status':   'check-deposit-status',
        'cancel_appointment':     'cancel-appointment',
        'schedule_followup':      'schedule-followup',
      };

      for (const block of content) {
        if (block.type === 'text' && block.text.trim()) leadInText.push(block.text.trim());
      }

      // Handle ALL tool_use blocks in this response (Claude can return multiple)
      const toolUses = content.filter(b => b.type === 'tool_use');
      const toolResults = [];

      for (const toolUse of toolUses) {
        let toolResult;
        try {
          const endpoint = endpointMap[toolUse.name];
          if (!endpoint) {
            toolResult = { error: `Unknown tool: ${toolUse.name}` };
          } else {
            const toolResp = await fetch(
              `http://127.0.0.1:${process.env.PORT || 3000}/tools/${endpoint}`, // this same server
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Internal-Token': INTERNAL_TOKEN },
                // The model has no reliable way to know the lead's number (it once passed "unknown", and
                // later whatever format the customer typed), so identity always comes from the lead record.
                body: JSON.stringify({
                  ...toolUse.input,
                  lead_id: lead.id,
                  lead_phone: lead.lead_phone,
                  lead_name: toolUse.input?.lead_name || lead.lead_name,
                })
              }
            );
            toolResult = await toolResp.json();
          }
        } catch(e) {
          toolResult = { error: 'Tool call failed: ' + e.message };
        }

        toolResults.push({
          type: 'tool_result',
          tool_use_id: toolUse.id,
          content: JSON.stringify(toolResult)
        });
      }

      currentMessages = [
        ...currentMessages,
        { role: 'assistant', content },
        { role: 'user', content: toolResults }
      ];
      continue;
    }

    if (stop_reason === 'refusal' || stop_reason === 'max_tokens') return replyText(aiData);

    const parts = [...leadInText, replyText(aiData)].filter(Boolean);
    return parts.length ? parts.join(`\n${SPLIT_TAG}\n`) : null;
  }
}
