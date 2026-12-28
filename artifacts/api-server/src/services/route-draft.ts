import { db, priceBotAbbreviations, priceBotProducts } from "@workspace/db";
import { findClosestProduct } from "../bot/search";
import { expandPlaceName, normalizeSearchText } from "./catalog-search";
import { draftFromCatalog, drivingRouteDetails, formatCatalogDistance, formatCatalogDuration, parseUnlistedRoute } from "./route-estimate";
import { catalogPlaceNames } from "../bot/engine";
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

type RouteFields = { name: string; aliases: string[]; priceMatrix: number[]; distance: string; duration: string; level: string; waitTime: string };

/**
 * Whatever the manager left empty when saving a route is filled in, like the quick add:
 * "אדם בית אל" → "אדם ⇔ בית אל" (full names, typed text kept as alias), the other vehicle
 * prices from routes with the same price, distance and time from Google Maps, price level
 * and side wait from similar routes. Anything the manager typed is kept as typed.
 */
export async function completeRouteFields<T extends RouteFields>(fields: T): Promise<T> {
  try {
    const [products, abbreviations] = await Promise.all([
      db.select().from(priceBotProducts),
      db.select({ shortcut: priceBotAbbreviations.shortcut, expansion: priceBotAbbreviations.expansion }).from(priceBotAbbreviations),
    ]);
    const typed = fields.name.trim();
    const parts = typed.includes("⇔") ? typed.split("⇔").map((part) => part.trim())
      : (() => { const route = parseUnlistedRoute(typed, catalogPlaceNames(products, abbreviations)); return route ? [route.origin, route.destination] : null; })();
    if (!parts || parts.length !== 2 || !parts.every(Boolean)) return fields;
    const [origin, destination] = parts.map((part) => expandPlaceName(part, abbreviations) || part);
    // A name already written as "X ⇔ Y" stays as the manager wrote it.
    const name = typed.includes("⇔") ? typed : `${origin} ⇔ ${destination}`;
    const typedAlias = typed.replace(/\s*⇔\s*/gu, " ").trim();
    const aliases = [...new Set([...fields.aliases, `${origin} ${destination}`, `${destination} ${origin}`, typedAlias])]
      .filter((alias) => alias && normalizeSearchText(alias) !== normalizeSearchText(name));
    const base = fields.priceMatrix[0];
    let priceMatrix = fields.priceMatrix;
    let level = fields.level;
    let waitTime = fields.waitTime;
    if (base > 0 && (priceMatrix.length !== 8 || priceMatrix.some((price) => !(price > 0)) || !level || !waitTime)) {
      const sides = priceMatrix.length === 8 && priceMatrix[1] > 0 ? priceMatrix[1] : null;
      const others = products.filter((product) => normalizeSearchText(product.name) !== normalizeSearchText(name));
      const draft = draftFromCatalog(base, sides, others);
      if (priceMatrix.length !== 8 || priceMatrix.some((price) => !(price > 0))) {
        priceMatrix = draft.priceMatrix.map((price, index) => (fields.priceMatrix.length === 8 && fields.priceMatrix[index] > 0 ? fields.priceMatrix[index] : price));
      }
      level ||= draft.level;
      waitTime ||= draft.waitTime;
    }
    let { distance, duration } = fields;
    if (!distance.trim() || !duration.trim()) {
      const route = await drivingRouteDetails(origin, destination).catch(() => null);
      if (route) {
        distance = distance.trim() || formatCatalogDistance(route.distanceKm);
        duration = duration.trim() || formatCatalogDuration(route.minutes);
      }
    }
    return { ...fields, name, aliases, priceMatrix, distance, duration, level, waitTime };
  } catch (error) {
    logger.warn({ err: error }, "Could not complete route details");
    return fields;
  }
}
