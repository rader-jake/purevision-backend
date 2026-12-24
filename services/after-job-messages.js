// Wording of the after-the-job texts. Staff see (and can edit) these before anything is sent.

const firstName = (name) => {
  const n = String(name || "").trim().split(/\s+/)[0];
  return !n || /^(there|customer|unknown)$/i.test(n) ? "there" : n.charAt(0).toUpperCase() + n.slice(1);
};

export function reviewText({ name, shop, reviewUrl, windowsOk }) {
  return windowsOk
    ? `Hi ${firstName(name)}, it's ${shop}. Your tint has had a few days to cure, so feel free to roll your windows down now. If you're happy with how it looks, would you leave us a quick Google review? ${reviewUrl}`
    : `Hi ${firstName(name)}, thanks for coming to ${shop}! If you're happy with your tint, would you leave us a quick Google review? It really helps: ${reviewUrl}`;
}

export function referralText({ name, shop, link, discountCents, raffle }) {
  const off = `$${(discountCents / 100).toFixed(discountCents % 100 ? 2 : 0)}`;
  const entry = raffle
    ? ` Every friend who gets tinted also puts ${raffle.entriesPerReferral} entries in your name for our ${raffle.prize} raffle, drawing ${raffle.drawing}.${raffle.rulesUrl ? ` Rules: ${raffle.rulesUrl}` : ""}`
    : "";
  return `Hi ${firstName(name)}, ${shop} here. Know someone who wants their windows tinted? Send them your link and they get ${off} off:\n${link}\n${entry ? `${entry.trim()}\n` : ""}Reply STOP to opt out.`;
}
