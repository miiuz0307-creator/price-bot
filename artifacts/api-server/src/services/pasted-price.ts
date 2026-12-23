/**
 * A full price message as the bot writes it ("🗺️ route … 🚗 4 מק' - ₪200 …"), pasted
 * or forwarded by a manager: the route name, the 8 prices and the details. Same rules
 * as the website's "הדבקת הודעת מחיר" (the app's parsePastedPriceMessage). Returns null
 * when the text is not such a message.
 */
export function parsePriceMessage(text: string) {
  // The automatic Jerusalem "neighborhood additions" block is added by the bot itself.
  const baseSection = text.split(/תוספת שכונות/u)[0] || text;
  const clean = (value: string | undefined) => (value || "").replace(/[*_`]/g, "").trim();
  const block = baseSection.split(/(?=🗺️)/u).find((part) => part.includes("🗺️"));
  if (!block) return null;
  const field = (label: string) => clean(block.match(new RegExp(`${label}\\s*-\\s*\\*?\\s*([^\\n]+)`, "u"))?.[1]);
  const title = clean(block.match(/🗺️\s*\*?([^\n*]+)\*?/u)?.[1]).replace("↔", "⇔").replace(/\s*-\s*1$/u, "").trim();
  const prices = [...block.matchAll(/₪\s*([\d,.]+)/gu)].map((match) => Number(match[1].replace(/,/g, ""))).filter((value) => Number.isFinite(value) && value > 0);
  if (!title || !title.includes("⇔") || prices.length < 8) return null;
  return {
    name: title,
    priceMatrix: prices.slice(0, 8).map((value) => Math.round(value)),
    distance: field("מרחק משוער"),
    duration: field("זמן משוער"),
    level: field("סוג מחירון"),
    waitTime: field("המתנה בצדדים"),
  };
}
