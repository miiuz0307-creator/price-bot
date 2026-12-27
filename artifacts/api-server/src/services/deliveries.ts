import { db, priceBotAbbreviations, priceBotDeliveries, priceBotProducts, type PriceBotDelivery } from "@workspace/db";
import { findClosestProduct } from "../bot/search";
import { expandCustomAbbreviations, normalizedSearchVariants } from "./catalog-search";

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
  const special = delivery?.specialPrice ?? ridePrice;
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
