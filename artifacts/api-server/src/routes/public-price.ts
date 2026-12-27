import { createHash, timingSafeEqual } from "node:crypto";
import { Router, type IRouter } from "express";
import { db, priceBotAbbreviations, priceBotProducts } from "@workspace/db";
import { findClosestProduct } from "../bot/search";
import { catalogPlaceNames, currentSurgeOffers } from "../bot/engine";
import { jerusalemRemoteNeighborhoodMatrix, jerusalemRemoteNeighborhoods } from "../bot/replies";
import { expandCustomAbbreviations } from "../services/catalog-search";
import { parseUnlistedRoute } from "../services/route-estimate";
import { logger } from "../lib/logger";
import { deliveryCategories, findDeliveryPrices } from "../services/deliveries";

/**
 * Read-only price API for outside systems (e.g. a phone line). The caller sends the
 * secret PRICE_API_KEY (hosting variable) and a route; it gets the same catalog
 * prices — and live surge prices — the WhatsApp bot answers. Nothing can be changed.
 *
 * GET /api/public/price?from=בני ברק&to=ירושלים   (or ?q=בני ברק ירושלים)
 * "sections" holds the route's extra price blocks (far neighborhoods and the like).
 * Header: x-api-key: <key>   (or ?key=<key>)
 */
export const publicPriceRouter: IRouter = Router();

const vehicles = [
  { key: "regular", label: "4 מקומות" },
  { key: "small_minivan", label: "6 מקומות קטן" },
  { key: "roomy_six", label: "6 מקומות מרווח" },
  { key: "sienna", label: "7 מקומות (סיינה)" },
] as const;

function keyOk(given: unknown) {
  const expected = process.env.PRICE_API_KEY;
  if (!expected || typeof given !== "string" || !given) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(given), digest(expected));
}

publicPriceRouter.get("/price", async (req, res, next) => {
  try {
    if (!keyOk(req.get("x-api-key") ?? req.query.key)) {
      res.status(401).json({ ok: false, error: "invalid api key" });
      return;
    }
    const text = (value: unknown) => (typeof value === "string" ? value.trim().slice(0, 100) : "");
    const from = text(req.query.from);
    const to = text(req.query.to);
    const query = from && to ? `${from} ${to}` : text(req.query.q);
    if (!query) {
      res.status(400).json({ ok: false, error: "send from and to (or q)" });
      return;
    }
    const [allProducts, abbreviations] = await Promise.all([
      db.select().from(priceBotProducts),
      db.select({ shortcut: priceBotAbbreviations.shortcut, expansion: priceBotAbbreviations.expansion }).from(priceBotAbbreviations),
    ]);
    const products = allProducts.filter((product) => product.active);
    const expand = (value: string) => expandCustomAbbreviations(value, abbreviations);
    // Exact matches only: a phone caller cannot see "did you mean…?".
    const result = findClosestProduct(products, expand(query), false);
    if (result?.kind !== "match" || result.corrected) {
      res.json({
        ok: true, found: false, query,
        suggestions: result?.kind === "ambiguous" ? result.suggestions : [],
      });
      return;
    }
    const product = result.product;
    const rawRoute = from && to ? { origin: from, destination: to }
      : parseUnlistedRoute(query, catalogPlaceNames(allProducts, abbreviations));
    const route = rawRoute ? { origin: expand(rawRoute.origin), destination: expand(rawRoute.destination) } : null;
    const adminId = Number(process.env.PRICE_API_ADMIN_ID ?? 1);
    const surges = await currentSurgeOffers(adminId, product, route, abbreviations).catch(() => []);
    const matrix = product.priceMatrix ?? [];
    const pricesOf = (values: number[]) => vehicles.map((vehicle, index) => ({
      vehicle: vehicle.key, label: vehicle.label,
      oneWay: values[index * 2] > 0 ? values[index * 2] : null,
      roundTrip: values[index * 2 + 1] > 0 ? values[index * 2 + 1] : null,
    }));
    res.json({
      ok: true, found: true, query,
      route: product.name,
      currency: product.currency,
      distance: product.distance || null,
      duration: product.duration || null,
      level: product.level || null,
      waitTime: product.waitTime || null,
      subtitle: product.subtitle || null,
      notes: product.notes || null,
      prices: vehicles.map((vehicle, index) => ({
        vehicle: vehicle.key, label: vehicle.label,
        oneWay: matrix[index * 2] > 0 ? matrix[index * 2] : null,
        roundTrip: matrix[index * 2 + 1] > 0 ? matrix[index * 2 + 1] : null,
        surge: surges.find((offer) => offer.vehicleType === vehicle.key && !offer.extraPassenger)?.price ?? null,
      })),
      // More price blocks of the same route, e.g. far neighborhoods ("נווה יעקב") —
      // the same blocks the WhatsApp bot shows under the main prices.
      sections: [...(product.sections ?? []).map((section) => ({
        title: section.title,
        subtitle: section.subtitle || null,
        distance: section.distance || null,
        duration: section.duration || null,
        level: section.level || null,
        waitTime: section.waitTime || null,
        prices: pricesOf(section.priceMatrix ?? []),
      })),
      // Jerusalem's far neighborhoods ("תוספת שכונות - ירושלים"), as the bot shows them.
      ...(() => {
        const remote = jerusalemRemoteNeighborhoodMatrix(product);
        return remote ? [{
          title: "תוספת שכונות - ירושלים",
          subtitle: jerusalemRemoteNeighborhoods.join(" / "),
          neighborhoods: jerusalemRemoteNeighborhoods,
          distance: null, duration: null, level: null,
          waitTime: product.waitTime || null,
          prices: pricesOf(remote),
        }] : [];
      })()],
      surges: surges.map((offer) => ({
        vehicle: offer.vehicleType, extraPassenger: offer.extraPassenger, price: offer.price,
        validUntil: offer.expiresAt.toISOString(),
      })),
    });
  } catch (error) {
    logger.warn({ err: error }, "Public price API failed");
    next(error);
  }
});


/**
 * Delivery prices — what the bot answers to "מ משלוח בב ים".
 * GET /api/public/delivery?from=בני ברק&to=ירושלים   (or ?q=בב ים), same key as /price.
 */
publicPriceRouter.get("/delivery", async (req, res, next) => {
  try {
    if (!keyOk(req.get("x-api-key") ?? req.query.key)) {
      res.status(401).json({ ok: false, error: "invalid api key" });
      return;
    }
    const text = (value: unknown) => (typeof value === "string" ? value.trim().slice(0, 100) : "");
    const from = text(req.query.from);
    const to = text(req.query.to);
    const query = from && to ? `${from} ${to}` : text(req.query.q);
    if (!query) {
      res.status(400).json({ ok: false, error: "send from and to (or q)" });
      return;
    }
    const prices = await findDeliveryPrices(query);
    const values = { envelope: prices.envelope, trunk: prices.trunk, special: prices.special };
    const found = Boolean(prices.name && (prices.envelope || prices.trunk || prices.special));
    res.json({
      ok: true, found, query,
      route: found ? prices.name : null,
      distance: prices.distance || null,
      duration: prices.duration || null,
      notes: prices.notes || null,
      // envelope = שקית / מעטפה, trunk = תופס פגאז' / למקדים, special = ספיישל
      categories: found ? deliveryCategories.map((category) => ({
        key: category.key, title: category.title, detail: category.detail, price: values[category.key] ?? null,
      })) : [],
    });
  } catch (error) {
    logger.warn({ err: error }, "Public delivery API failed");
    next(error);
  }
});
