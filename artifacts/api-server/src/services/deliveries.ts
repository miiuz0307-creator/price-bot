import { db, priceBotAbbreviations, priceBotDeliveries, priceBotProducts, type PriceBotDelivery } from "@workspace/db";
import { findClosestProduct } from "../bot/search";
import { expandCustomAbbreviations, expandPlaceName, normalizedSearchVariants } from "./catalog-search";
import { parseUnlistedRoute } from "./route-estimate";
import { catalogPlaceNames } from "../bot/engine";
import { eq } from "drizzle-orm";

/** The delivery categories, in the order the bot shows them. */
export const deliveryCategories = [
  { key: "envelope", icon: "✉️", title: "שקית / מעטפה", detail: "מסירה תוך מספר שעות" },
  { key: "trunk", icon: "🧳", title: "תופס פגאז' / למקדים", detail: "מסירה תוך 3–4 שעות" },
  { key: "special", icon: "🚖", title: "ספיישל", detail: "כמו מחיר נסיעה" },
] as const;

/** Is this text the same route as the delivery row (name or alias, either direction)? */
function sameRoute(delivery: PriceBotDelivery, variants: string[]) {
  return [delivery.name, ...delivery.aliases].some((candidate) =>
    normalizedSearchVariants(candidate).some((variant) => variants.includes(variant)));
}

/**
 * "בב ים" → the delivery prices of that route, and the special price (the route's
 * regular 4-seat ride price from the catalog). Exact matches only.
 */
export async function findDeliveryPrices(query: string) {
  const [deliveries, products, abbreviations] = await Promise.all([
    db.select().from(priceBotDeliveries),
    db.select().from(priceBotProducts),
    db.select({ shortcut: priceBotAbbreviations.shortcut, expansion: priceBotAbbreviations.expansion }).from(priceBotAbbreviations),
  ]);
  const expanded = expandCustomAbbreviations(query, abbreviations);
  const variants = normalizedSearchVariants(expanded);
  const catalog = findClosestProduct(products.filter((product) => product.active), expanded, false);
  const ride = catalog?.kind === "match" && !catalog.corrected ? catalog.product : null;
  const live = deliveries.filter((row) => row.active && !row.pending);
  const delivery = live.find((row) => sameRoute(row, variants))
    // Same route as the catalog's ride, written differently.
    ?? (ride ? live.find((row) => sameRoute(row, normalizedSearchVariants(ride.name))) : undefined)
    ?? null;
  const ridePrice = ride && Number(ride.priceMatrix?.[0] ?? ride.price) > 0 ? Number(ride.priceMatrix?.[0] ?? ride.price) : null;
  // The special is always the route's ride price (4 seats) — never typed in.
  const special = ridePrice;
  return {
    name: delivery?.name ?? ride?.name ?? null,
    envelope: delivery?.envelopePrice ?? null,
    trunk: delivery?.trunkPrice ?? null,
    special,
    ridePrice,
    notes: delivery?.notes ?? "",
    distance: ride?.distance || "",
    duration: ride?.duration || "",
  };
}

export function formatDeliveryResponse(prices: Awaited<ReturnType<typeof findDeliveryPrices>>, header: string, credit: string) {
  const values = { envelope: prices.envelope, trunk: prices.trunk, special: prices.special };
  const lines = deliveryCategories.flatMap((category) => {
    const price = values[category.key];
    return price ? [`${category.icon} *${category.title} -* ₪${price}`, `_${category.detail}_`, ""] : [];
  });
  return [
    header,
    "",
    "📦 *מחירון משלוחים*",
    `🗺️ *${prices.name}*`,
    "",
    prices.distance ? `🛤️ *מרחק משוער -* ${prices.distance}` : null,
    prices.duration ? `⌚️ *זמן משוער -* ${prices.duration}` : null,
    prices.distance || prices.duration ? "" : null,
    ...lines,
    !prices.envelope && !prices.trunk ? "ℹ️ למסלול הזה אין עדיין מחיר למשלוח רגיל." : null,
    prices.notes ? `📝 ${prices.notes}` : null,
    credit ? `\n${credit}` : null,
  ].filter((line) => line !== null).join("\n").replace(/\n{3,}/gu, "\n\n").trim();
}

/**
 * Someone asked the bot for a delivery price the list does not have: the route waits on the
 * deliveries page ("ממתינים לאישור") with how many times it was asked, so the manager can
 * fill in the prices and press ✓. Asking again only updates the counter.
 */
export async function recordDeliveryRequest(query: string, from: string) {
  const [deliveries, products, abbreviations] = await Promise.all([
    db.select().from(priceBotDeliveries),
    db.select().from(priceBotProducts),
    db.select({ shortcut: priceBotAbbreviations.shortcut, expansion: priceBotAbbreviations.expansion }).from(priceBotAbbreviations),
  ]);
  const route = parseUnlistedRoute(query, catalogPlaceNames(products, abbreviations));
  const name = route
    ? `${expandPlaceName(route.origin, abbreviations) || route.origin} ⇔ ${expandPlaceName(route.destination, abbreviations) || route.destination}`
    : expandCustomAbbreviations(query, abbreviations).trim();
  if (name.length < 3) return;
  const variants = [...normalizedSearchVariants(name), ...normalizedSearchVariants(expandCustomAbbreviations(query, abbreviations))];
  const existing = deliveries.find((row) => sameRoute(row, variants));
  const when = new Date().toLocaleString("he-IL", { timeZone: "Asia/Jerusalem", dateStyle: "short", timeStyle: "short" });
  if (existing) {
    if (!existing.pending) return;
    const count = Number(existing.sourceNote.match(/ביקשו בבוט (\d+)/u)?.[1] ?? 0) + 1;
    if (!/ביקשו בבוט/u.test(existing.sourceNote) && existing.sourceNote) return; // uploaded from a list: keep its note
    await db.update(priceBotDeliveries).set({ sourceNote: `ביקשו בבוט ${count} פעמים · אחרון ${when} (${from})` }).where(eq(priceBotDeliveries.id, existing.id));
    return;
  }
  await db.insert(priceBotDeliveries).values({
    name, aliases: query.trim() !== name ? [query.trim()] : [], envelopePrice: null, trunkPrice: null, specialPrice: null,
    notes: "", active: true, pending: true, sourceNote: `ביקשו בבוט 1 פעמים · אחרון ${when} (${from})`,
  });
}

/** Save delivery prices for a route from a manager's WhatsApp reply: add or update, approved. */
export async function saveDeliveryPrices(query: string, envelopePrice: number, trunkPrice: number | null) {
  await recordDeliveryRequest(query, "");
  const [deliveries, abbreviations] = await Promise.all([
    db.select().from(priceBotDeliveries),
    db.select({ shortcut: priceBotAbbreviations.shortcut, expansion: priceBotAbbreviations.expansion }).from(priceBotAbbreviations),
  ]);
  const variants = normalizedSearchVariants(expandCustomAbbreviations(query, abbreviations));
  const row = deliveries.find((delivery) => sameRoute(delivery, variants));
  if (!row) return null;
  const [saved] = await db.update(priceBotDeliveries)
    .set({ envelopePrice, trunkPrice: trunkPrice ?? row.trunkPrice, pending: false, active: true, updatedAt: new Date() })
    .where(eq(priceBotDeliveries.id, row.id)).returning();
  return saved;
}
