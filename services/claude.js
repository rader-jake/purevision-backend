// The model and request settings behind every AI reply (SMS, Instagram DMs, website chat).
// When Anthropic retires a model, this is the only place to change it.
export const CLAUDE_MODEL = 'claude-sonnet-5-6';

/** Calls the Messages API and returns the parsed response, including `type: "error"` responses. */
export async function createMessage(body) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      // If a safety check declines a reply, the API retries it on a backup model.
      'anthropic-beta': 'server-side-fallback-2026-07-01',
    },
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      // The model's thinking counts toward this limit, so it is far higher than a text message needs.
      max_tokens: 4000,
      // Low effort keeps replies quick.
      output_config: { effort: 'low' },
      fallbacks: 'default',
      ...body,
    }),
  });
  return res.json();
}

/** The text to show the customer, or null when there is none worth sending (declined or cut off). */
export function replyText(data) {
  if (data.stop_reason === 'refusal' || data.stop_reason === 'max_tokens') {
    console.error(`[Claude] No usable reply — stop_reason: ${data.stop_reason}`);
    return null;
  }
  // A response can open with thinking blocks, so pick text blocks by type, never by position.
  const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text.trim()).filter(Boolean).join('\n');
  return text || null;
}
