import { db, priceBotAbbreviations, priceBotProducts } from "@workspace/db";
import { findClosestProduct } from "../bot/search";
import { expandPlaceName, normalizeSearchText } from "./catalog-search";
import { draftFromCatalog, drivingRouteDetails, formatCatalogDistance, formatCatalogDuration } from "./route-estimate";
import { logger } from "../lib/logger";

/**
 * A new route from "origin, destination, price (and round trip)": the other vehicle
 * prices, price level and side wait come from catalog routes with the same price;
 * distance and time from Google Maps. Shared by the website's quick add and by a
 * manager's WhatsApp reply to a "no price" notification. Nothing is saved here.
 */
export async function buildRouteDraft(origin: string, destination: string, price: number, roundTrip: number | null) {
  const [products, abbreviations] = await Promise.all([
    db.select().from(priceBotProducts),
    db.select({ shortcut: priceBotAbbreviations.shortcut, expansion: priceBotAbbreviations.expansion }).from(priceBotAbbreviations),
  ]);
  const draft = draftFromCatalog(price, roundTrip, products);
  // "פת" → "פתח תקווה": the route gets full place names (like the rest of the catalog),
  // Google Maps is asked about the town, and what the manager typed stays an alias.
  const fullOrigin = expandPlaceName(origin, abbreviations) || origin;
  const fullDestination = expandPlaceName(destination, abbreviations) || destination;
  const name = `${fullOrigin} ⇔ ${fullDestination}`;
  const aliases = [...new Set([
    `${fullOrigin} ${fullDestination}`, `${fullDestination} ${fullOrigin}`,
    `${origin} ${destination}`, `${destination} ${origin}`,
  ])];
  const sameName = (value: string) => normalizeSearchText(value) === normalizeSearchText(name)
    || normalizeSearchText(value) === normalizeSearchText(`${fullDestination} ⇔ ${fullOrigin}`);
  let existing = products.find((product) => sameName(product.name)) ?? null;
  for (const query of [name, ...aliases]) {
    if (existing) break;
    const result = findClosestProduct(products, query, false);
    if (result?.kind === "match" && !result.corrected) existing = result.product;
  }
  let distance = "";
  let duration = "";
  let mapsFound = false;
  try {
    const route = await drivingRouteDetails(fullOrigin, fullDestination);
    if (route) {
      distance = formatCatalogDistance(route.distanceKm);
      duration = formatCatalogDuration(route.minutes);
      mapsFound = true;
    }
  } catch (error) {
    logger.warn({ err: error }, "Route draft: Google Maps lookup failed");
  }
  return {
    name, aliases, priceMatrix: draft.priceMatrix, distance, duration, level: draft.level, waitTime: draft.waitTime,
    similarRoutes: draft.similarRoutes, exactMatch: draft.exactMatch, mapsFound, existing,
  };
}
