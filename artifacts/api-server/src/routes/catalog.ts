import { Router, type IRouter, type RequestHandler } from "express";
import { createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import {
  and,
  desc,
  eq,
  gt,
  isNull,
  sql,
} from "drizzle-orm";
import {
  CreateAdminBody,
  CreateAdminResponse,
  CreateAbbreviationBody,
  CreateAbbreviationResponse,
  CreateProductBody,
  CreateProductResponse,
  CreateTargetBody,
  CreateTargetResponse,
  BootstrapOwnerCodeBody,
  BootstrapOwnerCodeResponse,
  ApproveLookupEstimateParams,
  ApproveLookupEstimateResponse,
  DeleteAdminParams,
  DeleteAbbreviationParams,
  DeleteLookupRequestParams,
  DeleteProductParams,
  DeleteTargetParams,
  GetDashboardSummaryResponse,
  GetSurgeStatusResponse,
  GetAuthStatusResponse,
  GetCurrentSessionResponse,
  GetWhatsAppStatusResponse,
  ListAdminsResponse,
  ListAbbreviationsResponse,
  ListLoginAdminsResponse,
  LoginAdminBody,
  LoginAdminResponse,
  LogoutAdminResponse,
  ListLookupRequestsResponse,
  ListProductsResponse,
  ListTargetsResponse,
  ListWhatsAppGroupsResponse,
  ReceiveWhatsAppMessageBody,
  ReceiveWhatsAppMessageResponse,
  StartSurgeMonitoringBody,
  StartSurgeMonitoringResponse,
  StopSurgeMonitoringResponse,
  UpdateProductBody,
  UpdateAbbreviationBody,
  UpdateAbbreviationParams,
  UpdateAbbreviationResponse,
  UpdateProductParams,
  UpdateProductResponse,
  UpdateTargetBody,
  UpdateTargetParams,
  UpdateTargetResponse,
  SetAdminCodeParams,
  SetAdminCodeBody,
} from "@workspace/api-zod";
import {
  db,
  priceBotAdmins,
  priceBotAbbreviations,
  priceBotLookups,
  priceBotProducts,
  priceBotSurgeOffers,
  priceBotSurgeSettings,
  priceBotTargets,
} from "@workspace/db";
import { whatsappWeb, type IncomingWhatsAppMessage } from "../services/whatsapp-web";
import { expandCustomAbbreviations, expandPlaceName, isBuiltInAbbreviation, normalizeSearchText, normalizedSearchVariants } from "../services/catalog-search";
import { drivingDistanceKm, drivingRouteDetails, draftFromCatalog, formatCatalogDistance, formatCatalogDuration, estimateReferenceRoute, estimatedPriceMatrix, estimatedWaitTime, formatRouteEstimate, isIntraCityRoute, parseUnlistedRoute, requiresManualCatalogPrice, resolveRouteAddresses } from "../services/route-estimate";
import { formatBillingCalculation, parseBillingAmount } from "../services/billing-calculator";
import { logger } from "../lib/logger";
import { buildRouteDraft, completeRouteFields } from "../services/route-draft";
import { catalogPlaceNames } from "../bot/engine";
import { priceBotDeliveries, type PriceBotDelivery } from "@workspace/db";
import { formatSurgePrice, isSurgeAboveCatalog, isSurgeActiveAt, matchSurgeProduct, matchesSurgeDirection, parseSurgeQuotes, sortSurgeOffers, surgeDirectionKey, surgeEffectiveExpiry, surgeLifetimeMs } from "../services/surge-pricing";

import { sessionCookieName, sessionLifetimeMs, scrypt, hashCode, verifyCode, validCode, loginKeys, loginRetryAfterSeconds, recordLoginFailure, rejectIfLoginBlocked, loginFailures, sendSession, endCurrentSession, revokeAllSessions, requireAdmin, requireOwner, requirePermission, hasPermission, effectivePermissions, isPermission, allPermissions, workspaceId, type Permission, type AuthAdmin } from "../auth/admin-auth";
import { normalizePhone, normalizeIdentifier } from "../lib/identifiers";
import { findClosestProduct } from "../bot/search";
import { messageCredit, messageHeader, formatProductResponse, formatHourlyPricingResponse, formatExtrasResponse } from "../bot/replies";
import { normalizeCurrency, productDto, adminDto, targetDto, lookupRequestDto } from "./dto";
import { primaryOwnerPhone, primaryOwnerLabel, ownerBootstrapAllowed, getOrCreateOwnerAdmin } from "../services/owner";

import { audit } from "../services/audit";
import { stripProductLinks } from "../lib/strip-links";

const router: IRouter = Router();

/** Extra price blocks: trimmed text, 8 positive prices (or one), at most 6 blocks. */
function cleanSections(sections: { title: string; subtitle?: string; distance?: string; duration?: string; level?: string; priceMatrix: number[]; waitTime?: string }[] | undefined) {
  return (sections ?? [])
    .filter((section) => section.title?.trim() && section.priceMatrix?.length && section.priceMatrix.every((price) => Number.isFinite(price) && price > 0))
    .slice(0, 6)
    .map((section) => ({
      title: section.title.trim(),
      ...(section.subtitle?.trim() ? { subtitle: section.subtitle.trim() } : {}),
      ...(section.distance?.trim() ? { distance: section.distance.trim() } : {}),
      ...(section.duration?.trim() ? { duration: section.duration.trim() } : {}),
      ...(section.level?.trim() ? { level: section.level.trim() } : {}),
      priceMatrix: section.priceMatrix.length >= 8 ? section.priceMatrix.slice(0, 8) : [section.priceMatrix[0]],
      ...(section.waitTime?.trim() ? { waitTime: section.waitTime.trim() } : {}),
    }));
}

router.get("/products", async (_req, res, next) => {
  try {
    const rows = await db.select().from(priceBotProducts).orderBy(priceBotProducts.name);
    res.json(ListProductsResponse.parse(rows.map(productDto)));
  } catch (error) {
    next(error);
  }
});

// Fill in a new route from "origin, destination, price": the other vehicle prices,
// price level and side wait come from catalog routes with the same price; distance and
// time come from Google Maps. Nothing is saved — the manager checks and saves.
router.post("/products/draft", requirePermission("catalog.edit"), async (req, res, next) => {
  try {
    const origin = String(req.body?.origin ?? "").trim().slice(0, 100);
    const destination = String(req.body?.destination ?? "").trim().slice(0, 100);
    const price = Math.round(Number(req.body?.price));
    const roundTripRaw = req.body?.roundTripPrice;
    const roundTrip = roundTripRaw === undefined || roundTripRaw === null || roundTripRaw === "" ? null : Math.round(Number(roundTripRaw));
    if (!origin || !destination || !(price > 0) || (roundTrip !== null && !(roundTrip > 0))) {
      res.status(400).json({ error: "מלאו מוצא, יעד ומחיר תקין." });
      return;
    }
    const draft = await buildRouteDraft(origin, destination, price, roundTrip);
    res.json({
      ...draft,
      existing: draft.existing ? { id: draft.existing.id, name: draft.existing.name } : null,
    });
  } catch (error) {
    next(error);
  }
});

router.post("/products", requirePermission("catalog.edit"), async (req, res, next) => {
  try {
    const data = stripProductLinks(CreateProductBody.parse(req.body));
    // Fill in what was left empty (full route name, other vehicle prices, km, time, level, wait).
    const completed = await completeRouteFields({
      name: data.name, aliases: data.aliases ?? [], priceMatrix: data.priceMatrix ?? [data.price],
      distance: data.distance ?? "", duration: data.duration ?? "", level: data.level ?? "", waitTime: data.waitTime ?? "",
    });
    const [row] = await db
      .insert(priceBotProducts)
      .values({
        name: completed.name,
        price: String(data.price),
        currency: normalizeCurrency(data.currency),
        aliases: completed.aliases.length ? completed.aliases : [completed.name],
        distance: completed.distance,
        duration: completed.duration,
        level: completed.level,
        priceMatrix: completed.priceMatrix,
        waitTime: completed.waitTime,
        active: data.active ?? true,
        subtitle: data.subtitle?.trim() ?? "",
        notes: data.notes?.trim() ?? "",
        sections: cleanSections(data.sections),
      })
      .returning();
    void audit(req, "product.create", { type: "product", id: row.id }, { label: row.name, priceMatrix: row.priceMatrix });
    res.status(201).json(CreateProductResponse.parse(productDto(row)));
  } catch (error) {
    next(error);
  }
});

router.patch("/products/:id", requirePermission("catalog.edit"), async (req, res, next) => {
  try {
    const { id } = UpdateProductParams.parse(req.params);
    const data = stripProductLinks(UpdateProductBody.parse(req.body));
    const [current] = await db.select().from(priceBotProducts).where(eq(priceBotProducts.id, id));
    if (!current) {
      res.status(404).json({ error: "המחיר לא נמצא" });
      return;
    }
    // Fill in empty details only when the route itself was edited (not e.g. a quick on/off).
    const edited = ["name", "price", "priceMatrix", "distance", "duration", "level", "waitTime"].some((key) => key in data);
    const merged = {
      name: data.name ?? current.name, aliases: data.aliases ?? current.aliases, priceMatrix: data.priceMatrix ?? current.priceMatrix,
      distance: data.distance ?? current.distance, duration: data.duration ?? current.duration,
      level: data.level ?? current.level, waitTime: data.waitTime ?? current.waitTime,
    };
    const completed = edited ? await completeRouteFields(merged) : merged;
    const [row] = await db
      .update(priceBotProducts)
      .set({
        name: completed.name,
        price: data.price === undefined ? current.price : String(data.price),
        currency: normalizeCurrency(data.currency ?? current.currency),
        aliases: completed.aliases,
        distance: completed.distance,
        duration: completed.duration,
        level: completed.level,
        priceMatrix: completed.priceMatrix,
        waitTime: completed.waitTime,
        active: data.active ?? current.active,
        subtitle: data.subtitle === undefined ? current.subtitle : data.subtitle.trim(),
        notes: data.notes === undefined ? current.notes : data.notes.trim(),
        sections: data.sections === undefined ? current.sections : cleanSections(data.sections),
        updatedAt: new Date(),
      })
      .where(eq(priceBotProducts.id, id))
      .returning();
    void audit(req, "product.update", { type: "product", id: row.id }, { label: row.name, fields: Object.keys(data), ...(JSON.stringify(current.priceMatrix) !== JSON.stringify(row.priceMatrix) ? { before: current.priceMatrix, after: row.priceMatrix } : {}) });
    res.json(UpdateProductResponse.parse(productDto(row)));
  } catch (error) {
    next(error);
  }
});

router.delete("/products/:id", requirePermission("catalog.edit"), async (req, res, next) => {
  try {
    const { id } = DeleteProductParams.parse(req.params);
    const [deleted] = await db.delete(priceBotProducts).where(eq(priceBotProducts.id, id)).returning();
    if (deleted) void audit(req, "product.delete", { type: "product", id }, { label: deleted.name, priceMatrix: deleted.priceMatrix });
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

export function parseAbbreviation(input: { shortcut: string; expansion: string }) {
  const shortcut = input.shortcut.trim();
  const expansion = input.expansion.trim().replace(/\s+/gu, " ");
  if (!/^[\p{L}\p{N}]{2,20}$/u.test(shortcut)
    || !/^[\p{L}\p{N}][\p{L}\p{N}\s,.'׳״-]{1,79}$/u.test(expansion)
    || normalizeSearchText(shortcut) === normalizeSearchText(expansion)) return null;
  return { shortcut, expansion, normalizedShortcut: normalizeSearchText(shortcut) };
}

export function abbreviationDto(row: typeof priceBotAbbreviations.$inferSelect) {
  return { id: row.id, shortcut: row.shortcut, expansion: row.expansion, updatedAt: row.updatedAt.toISOString() };
}

export function isAbbreviationConflict(error: unknown): boolean {
  const value = error as { code?: string; cause?: { code?: string } };
  return value?.code === "23505" || value?.cause?.code === "23505";
}

router.get("/abbreviations", async (_req, res, next) => {
  try {
    const rows = await db.select().from(priceBotAbbreviations).orderBy(priceBotAbbreviations.shortcut);
    res.json(ListAbbreviationsResponse.parse(rows.map(abbreviationDto)));
  } catch (error) { next(error); }
});

router.post("/abbreviations", requirePermission("catalog.edit"), async (req, res, next) => {
  try {
    const body = CreateAbbreviationBody.safeParse(req.body);
    const data = body.success ? parseAbbreviation(body.data) : null;
    if (!data) { res.status(400).json({ error: "הזינו קיצור בן 2–20 תווים ושם מקום מלא." }); return; }
    if (isBuiltInAbbreviation(data.shortcut)) {
      res.status(409).json({ error: "הקיצור כבר מוגדר בבוט ואי אפשר לשנותו כאן." });
      return;
    }
    const [row] = await db.insert(priceBotAbbreviations).values(data).onConflictDoNothing().returning();
    if (!row) { res.status(409).json({ error: "הקיצור כבר קיים." }); return; }
    void audit(req, "abbreviation.create", { type: "abbreviation", id: row.id }, { label: `${row.shortcut} → ${row.expansion}` });
    res.status(201).json(CreateAbbreviationResponse.parse(abbreviationDto(row)));
  } catch (error) { next(error); }
});

router.patch("/abbreviations/:id", requirePermission("catalog.edit"), async (req, res, next) => {
  try {
    const { id } = UpdateAbbreviationParams.parse(req.params);
    const body = UpdateAbbreviationBody.safeParse(req.body);
    const data = body.success ? parseAbbreviation(body.data) : null;
    if (!data) { res.status(400).json({ error: "הזינו קיצור בן 2–20 תווים ושם מקום מלא." }); return; }
    if (isBuiltInAbbreviation(data.shortcut)) {
      res.status(409).json({ error: "הקיצור כבר מוגדר בבוט ואי אפשר לשנותו כאן." });
      return;
    }
    const [row] = await db.update(priceBotAbbreviations)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(priceBotAbbreviations.id, id)).returning();
    if (!row) { res.status(404).json({ error: "הקיצור לא נמצא." }); return; }
    void audit(req, "abbreviation.update", { type: "abbreviation", id: row.id }, { label: `${row.shortcut} → ${row.expansion}` });
    res.json(UpdateAbbreviationResponse.parse(abbreviationDto(row)));
  } catch (error) {
    if (isAbbreviationConflict(error)) { res.status(409).json({ error: "הקיצור כבר קיים." }); return; }
    next(error);
  }
});

router.delete("/abbreviations/:id", requirePermission("catalog.edit"), async (req, res, next) => {
  try {
    const { id } = DeleteAbbreviationParams.parse(req.params);
    const [row] = await db.delete(priceBotAbbreviations).where(eq(priceBotAbbreviations.id, id)).returning();
    if (!row) { res.status(404).json({ error: "הקיצור לא נמצא." }); return; }
    void audit(req, "abbreviation.delete", { type: "abbreviation", id }, { label: `${row.shortcut} → ${row.expansion}` });
    res.status(204).end();
  } catch (error) { next(error); }
});

// --- Delivery prices ("מ משלוח בב ים") ---------------------------------------------

type RideIndex = Map<string, number>;

/**
 * Ride price (4 seats) per route name variant, built once per request: a delivery route
 * looks up its special by exact name (either direction) — no fuzzy search per row, which
 * took minutes for ~1,500 routes and blocked the bot meanwhile.
 */
function buildRideIndex(products: (typeof priceBotProducts.$inferSelect)[]): RideIndex {
  const index: RideIndex = new Map();
  for (const product of products) {
    const price = Number(product.priceMatrix?.[0] ?? product.price);
    if (!(price > 0)) continue;
    for (const variant of [product.name, ...product.aliases].flatMap((value) => normalizedSearchVariants(value))) {
      if (!index.has(variant)) index.set(variant, price);
    }
  }
  return index;
}

function ridePriceFor(row: PriceBotDelivery, index: RideIndex) {
  for (const variant of [row.name, ...row.aliases].flatMap((value) => normalizedSearchVariants(value))) {
    const price = index.get(variant);
    if (price) return price;
  }
  return null;
}

async function deliveryDto(row: PriceBotDelivery, index?: RideIndex) {
  const rides = index ?? buildRideIndex((await db.select().from(priceBotProducts)).filter((product) => product.active));
  return {
    id: row.id, name: row.name, aliases: row.aliases,
    envelopePrice: row.envelopePrice ?? null, trunkPrice: row.trunkPrice ?? null,
    fixedSpecialPrice: row.specialPrice ?? null,
    specialPrice: ridePriceFor(row, rides),
    notes: row.notes, active: row.active, pending: row.pending, sourceNote: row.sourceNote,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function parseDelivery(body: unknown) {
  const value = (body ?? {}) as Record<string, unknown>;
  const name = String(value.name ?? "").replace(/\s*(?:<=>|<->|↔|⟷)\s*/gu, " ⇔ ").trim().slice(0, 120);
  const aliases = (Array.isArray(value.aliases) ? value.aliases : String(value.aliases ?? "").split(","))
    .map((alias) => String(alias).trim()).filter(Boolean).slice(0, 30);
  const price = (input: unknown) => {
    if (input === null || input === undefined || input === "") return null;
    const number = Math.round(Number(input));
    return Number.isFinite(number) && number > 0 && number < 100_000 ? number : Number.NaN;
  };
  const envelopePrice = price(value.envelopePrice);
  const trunkPrice = price(value.trunkPrice);
  // The special is the ride price; a typed special price is no longer used.
  const specialPrice = null;
  if (name.length < 3 || [envelopePrice, trunkPrice, specialPrice].some((item) => Number.isNaN(item))) return null;
  return {
    name, aliases: [...new Set(aliases)], envelopePrice, trunkPrice, specialPrice,
    notes: String(value.notes ?? "").trim().slice(0, 500),
    active: value.active === undefined ? true : Boolean(value.active),
    // Saving from the page (✓ or edit) approves an uploaded route.
    pending: value.pending === true,
  };
}

router.get("/deliveries", async (_req, res, next) => {
  try {
    const [rows, products] = await Promise.all([
      db.select().from(priceBotDeliveries).orderBy(priceBotDeliveries.name),
      db.select().from(priceBotProducts),
    ]);
    const index = buildRideIndex(products.filter((product) => product.active));
    res.json(await Promise.all(rows.map((row) => deliveryDto(row, index))));
  } catch (error) { next(error); }
});

/**
 * "בב ים" or "בב ⇔ ים" → "בני ברק ⇔ ירושלים": shortcuts (built-in and the manager's own)
 * become full place names, as in the catalog; what was typed is kept as an alias.
 */
async function expandDeliveryRoute<T extends { name: string; aliases: string[] }>(data: T): Promise<T> {
  const [products, abbreviations] = await Promise.all([
    db.select().from(priceBotProducts),
    db.select({ shortcut: priceBotAbbreviations.shortcut, expansion: priceBotAbbreviations.expansion }).from(priceBotAbbreviations),
  ]);
  const typed = data.name;
  const parts = typed.includes("⇔") ? typed.split("⇔").map((part) => part.trim())
    : (() => { const route = parseUnlistedRoute(typed, catalogPlaceNames(products, abbreviations)); return route ? [route.origin, route.destination] : null; })();
  if (!parts || parts.length !== 2 || !parts.every(Boolean)) return data;
  const [origin, destination] = parts.map((part) => expandPlaceName(part, abbreviations) || part);
  const name = `${origin} ⇔ ${destination}`;
  const typedAlias = typed.replace(/\s*⇔\s*/gu, " ").trim();
  const aliases = [...new Set([...data.aliases, ...(name !== typed ? [typedAlias] : [])])].filter((alias) => alias && alias !== name);
  return { ...data, name, aliases };
}

router.post("/deliveries", requirePermission("catalog.edit"), async (req, res, next) => {
  try {
    const parsed = parseDelivery(req.body);
    const data = parsed && await expandDeliveryRoute(parsed);
    if (!data) { res.status(400).json({ error: "הזינו שם מסלול ומחירים תקינים." }); return; }
    const [row] = await db.insert(priceBotDeliveries).values(data).returning();
    void audit(req, "delivery.create", { type: "delivery", id: row.id }, { label: row.name, envelope: row.envelopePrice, trunk: row.trunkPrice });

    res.status(201).json(await deliveryDto(row));
  } catch (error) { next(error); }
});

router.patch("/deliveries/:id", requirePermission("catalog.edit"), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const parsed = parseDelivery(req.body);
    const data = parsed && await expandDeliveryRoute(parsed);
    if (!Number.isInteger(id) || !data) { res.status(400).json({ error: "הזינו שם מסלול ומחירים תקינים." }); return; }
    const [row] = await db.update(priceBotDeliveries).set({ ...data, updatedAt: new Date() }).where(eq(priceBotDeliveries.id, id)).returning();
    if (!row) { res.status(404).json({ error: "המשלוח לא נמצא." }); return; }
    void audit(req, "delivery.update", { type: "delivery", id: row.id }, { label: row.name, envelope: row.envelopePrice, trunk: row.trunkPrice });

    res.json(await deliveryDto(row));
  } catch (error) { next(error); }
});

router.delete("/deliveries/:id", requirePermission("catalog.edit"), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const [row] = Number.isInteger(id) ? await db.delete(priceBotDeliveries).where(eq(priceBotDeliveries.id, id)).returning() : [];
    if (!row) { res.status(404).json({ error: "המשלוח לא נמצא." }); return; }
    void audit(req, "delivery.delete", { type: "delivery", id }, { label: row.name });

    res.status(204).end();
  } catch (error) { next(error); }
});

export default router;
