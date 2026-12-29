import { Router, type IRouter, type RequestHandler } from "express";
import { createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import {
  or,
  and,
  desc,
  eq,
  gt,
  isNull,
  isNotNull,
  gte,
  lte,
  inArray,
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
  migrationsReady,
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
import { expandCustomAbbreviations, isBuiltInAbbreviation, normalizeSearchText, normalizedSearchVariants } from "../services/catalog-search";
import { drivingDistanceKm, estimateReferenceRoute, estimatedPriceMatrix, estimatedWaitTime, formatRouteEstimate, isIntraCityRoute, parseUnlistedRoute, requiresManualCatalogPrice, resolveRouteAddresses } from "../services/route-estimate";
import { formatBillingCalculation, parseBillingAmount } from "../services/billing-calculator";
import { logger } from "../lib/logger";
import { notifyWorkspace } from "../services/push";
import { publish } from "../services/live";
import { telegramBot } from "../services/telegram";
import { formatSurgePrice, isSurgeAboveCatalog, isSurgeActiveAt, matchSurgeProduct, matchesSurgeDirection, parseSurgeQuotes, sortSurgeOffers, surgeDirectionKey, surgeEffectiveExpiry, surgeLifetimeMs } from "../services/surge-pricing";

import { sessionCookieName, sessionLifetimeMs, scrypt, hashCode, verifyCode, validCode, loginKeys, loginRetryAfterSeconds, recordLoginFailure, rejectIfLoginBlocked, loginFailures, sendSession, endCurrentSession, revokeAllSessions, requireAdmin, requireOwner, requirePermission, hasPermission, effectivePermissions, isPermission, allPermissions, workspaceId, type Permission, type AuthAdmin } from "../auth/admin-auth";
import { normalizePhone, normalizeIdentifier } from "../lib/identifiers";
import { findClosestProduct } from "../bot/search";
import { messageCredit, messageHeader, formatProductResponse, formatHourlyPricingResponse, formatExtrasResponse } from "../bot/replies";
import { normalizeCurrency, productDto, adminDto, targetDto, lookupRequestDto } from "../routes/dto";
import { audit } from "../services/audit";
import { buildRouteDraft } from "../services/route-draft";
import { parsePriceMessage } from "../services/pasted-price";
import { findDeliveryPrices, formatDeliveryResponse, recordDeliveryRequest, saveDeliveryPrices } from "../services/deliveries";
import { priceBotDeliveries } from "@workspace/db";
import { stripProductLinks } from "../lib/strip-links";
import { primaryOwnerPhone, primaryOwnerLabel, ownerBootstrapAllowed, getOrCreateOwnerAdmin } from "../services/owner";

/**
 * Single place names the bot knows: both endpoints of every catalog route
 * ("בני ברק ⇔ ירושלים" → "בני ברק", "ירושלים"), single-place aliases and
 * custom shortcuts. Aliases that spell a whole route ("בב ים") are left out:
 * read as one place they hid the second endpoint, so a group quote "בב ים 260"
 * was ignored and "מ בני ברק ירושלים" never showed a live surge price.
 */
export function catalogPlaceNames(
  products: readonly { name: string; aliases: string[] }[],
  abbreviations: readonly { shortcut: string }[],
) {
  return [
    ...products.flatMap((product) => {
      const routeVariants = new Set(normalizedSearchVariants(product.name));
      const placeAliases = product.aliases.filter((alias) =>
        !normalizedSearchVariants(alias).some((variant) => routeVariants.has(variant)));
      return [product.name, ...placeAliases].flatMap((name) => name.split("⇔").map((place) => place.trim()).filter(Boolean));
    }),
    ...abbreviations.map((row) => row.shortcut),
  ];
}

/**
 * Active users who work in this WhatsApp workspace: its owner plus anyone it is
 * shared with. Management commands and missing-price alerts stay inside it
 * (before, every manager in the system received every workspace's alerts).
 */
const noPriceNotificationTitle = "📍 *בקשת מחיר ללא מחיר במחירון*";
const deliveryNotificationTitle = "📍 *בקשת מחיר משלוח ללא מחיר*";

/**
 * Who gets "no price" notifications on WhatsApp: the workspace's managers, plus the
 * numbers in PRICE_REQUEST_NOTIFY_PHONES (comma separated) — once each.
 */
async function priceRequestRecipients(adminId: number) {
  const members = await workspaceMembers(adminId);
  const extra = (process.env.PRICE_REQUEST_NOTIFY_PHONES ?? "").split(/[,\s]+/u).filter(Boolean);
  return [...new Set([...members.map((member) => member.phone), ...extra].map(normalizePhone).filter((phone) => phone.length >= 11))];
}

/**
 * A manager replies to a "no price" notification with the price ("120" or "120 220"):
 * the route is added to the catalog at once, filled in like the website's quick add.
 * Returns the reply text, or null when the message is not such a reply.
 */
async function addRouteFromNotificationReply(adminId: number, from: string, body: string, quoted: string | undefined) {
  if (quoted?.includes(deliveryNotificationTitle)) return addDeliveryFromNotificationReply(adminId, from, body, quoted);
  if (!quoted?.includes(noPriceNotificationTitle)) return null;
  // Either a whole price message (pasted or forwarded, with ₪ prices) or only the
  // price(s): "120" / "120 220". Anything else — km, minutes, chat — is not a price.
  if (/^\s*(?:אשר|אישור|מאשר|מאושר|כן|ok|אוקיי)\s*[.!]?\s*$/iu.test(body)) {
    const allowedToApprove = await priceRequestRecipients(adminId);
    if (!allowedToApprove.includes(normalizePhone(from))) return "אין לך הרשאה להוסיף מחירים למחירון.";
    return approveEstimateFromReply(adminId, from, quoted);
  }
  const pasted = parsePriceMessage(body);
  const shortPrices = body.trim().match(/^₪?\s*(\d{2,4})(?:\s*[,/\s]\s*₪?\s*(\d{2,4}))?\s*₪?$/u);
  if (!pasted && !shortPrices) {
    return /\d/u.test(body)
      ? "לא הבנתי את המחיר. השב/י להתראה רק עם המחיר לרכב רגיל (למשל 120), או 120 220 עם צדדים — או הדבק/י הודעת מחיר מלאה של הבוט."
      : null;
  }
  const allowed = await priceRequestRecipients(adminId);
  if (!allowed.includes(normalizePhone(from))) return "אין לך הרשאה להוסיף מחירים למחירון.";
  if (pasted) return saveRouteFromPriceMessage(adminId, from, pasted);
  const numbers = [Number(shortPrices![1]), ...(shortPrices![2] ? [Number(shortPrices![2])] : [])];
  const routeLine = quoted.split("\n").find((line) => line.startsWith("מסלול:"))?.replace(/^מסלול:\s*/u, "").replace(/^מ\s+/u, "").trim() ?? "";
  if (/^משלוח/u.test(routeLine)) return "זו בקשת מחיר משלוח — מחירי משלוחים מוסיפים באתר הניהול, בעמוד \"משלוחים\".";
  const [products, abbreviations] = await Promise.all([
    db.select().from(priceBotProducts),
    db.select({ shortcut: priceBotAbbreviations.shortcut, expansion: priceBotAbbreviations.expansion }).from(priceBotAbbreviations),
  ]);
  const route = parseUnlistedRoute(routeLine, catalogPlaceNames(products, abbreviations));
  if (!route) return `לא הצלחתי להבין את המסלול "${routeLine}". הוסיפו אותו באתר הניהול.`;
  const [price, roundTrip = null] = numbers;
  const draft = await buildRouteDraft(route.origin, route.destination, price, roundTrip);
  if (draft.existing) {
    return `ℹ️ המסלול *${draft.existing.name}* כבר קיים במחירון — לא שיניתי אותו. לשינוי מחיר היכנסו לאתר הניהול.`;
  }
  const [row] = await db.insert(priceBotProducts).values({
    name: draft.name, price: String(price), currency: "ILS", aliases: draft.aliases,
    distance: draft.distance, duration: draft.duration, level: draft.level, waitTime: draft.waitTime,
    priceMatrix: draft.priceMatrix, active: true, subtitle: "", notes: "", sections: [],
  }).returning();
  publish(["catalog"]);
  void audit(null, "product.create", { type: "product", id: row.id }, { label: row.name, priceMatrix: row.priceMatrix, via: "whatsapp-reply", by: normalizePhone(from) }, null);
  logger.info({ adminId, route: row.name, priceMatrix: row.priceMatrix }, "Route added from WhatsApp reply");
  return routeSavedReply(row, "נוסף למחירון",
    draft.exactMatch ? "שאר המחירים הועתקו ממסלולים עם אותו מחיר." : "שאר המחירים חושבו לפי המסלולים הכי קרובים — כדאי לבדוק באתר.");
}

/** A manager answers a delivery notification with "80" or "80 120": the route's delivery prices. */
async function addDeliveryFromNotificationReply(adminId: number, from: string, body: string, quoted: string) {
  const match = body.trim().match(/^₪?\s*(\d{2,4})(?:\s*[,/\s]\s*₪?\s*(\d{2,4}))?\s*₪?$/u);
  if (!match) return /\d/u.test(body) ? "לא הבנתי. השב/י עם מחיר שקית / מעטפה, ואפשר גם פגאז' — למשל: 80 120." : null;
  const allowed = await priceRequestRecipients(adminId);
  if (!allowed.includes(normalizePhone(from))) return "אין לך הרשאה להוסיף מחירים.";
  const routeText = quoted.split("\n").find((line) => line.startsWith("מסלול:"))?.replace(/^מסלול:\s*/u, "").trim() ?? "";
  const saved = await saveDeliveryPrices(routeText, Number(match[1]), match[2] ? Number(match[2]) : null);
  if (!saved) return `לא הצלחתי להבין את המסלול "${routeText}". הוסיפו אותו בעמוד "משלוחים" באתר.`;
  return [`✅ *מחיר משלוח נשמר: ${saved.name}*`, "", `✉️ שקית / מעטפה: ₪${saved.envelopePrice}`,
    saved.trunkPrice ? `🧳 תופס פגאז' / למקדים: ₪${saved.trunkPrice}` : undefined, "🚖 ספיישל: כמו מחיר נסיעה"]
    .filter((line) => line !== undefined).join("\n");
}

/** "אשר" on a notification: the estimate the bot sent becomes the catalog price (as on the website). */
async function approveEstimateFromReply(adminId: number, from: string, quoted: string) {
  const routeText = quoted.split("\n").find((line) => line.startsWith("מסלול:"))?.replace(/^מסלול:\s*/u, "").trim() ?? "";
  const recent = await db.select().from(priceBotLookups)
    .where(and(eq(priceBotLookups.adminId, adminId), isNotNull(priceBotLookups.estimate)))
    .orderBy(desc(priceBotLookups.createdAt)).limit(300);
  const request = recent.find((row) => row.body.trim() === routeText);
  const estimate = request?.estimate;
  if (!request || !estimate || estimate.priceMatrix.length !== 8 || estimate.priceMatrix.some((price) => !(price > 0))) {
    return "לא מצאתי הערכה ממתינה לבקשה הזו (אולי כבר אושרה או נמחקה). אפשר להשיב עם המחיר, למשל 120 220.";
  }
  const reply = await saveRouteFromPriceMessage(adminId, from, {
    name: estimate.name, priceMatrix: estimate.priceMatrix,
    distance: `${estimate.distanceKm.toLocaleString("he-IL", { maximumFractionDigits: 1 })} ק״מ`,
    duration: "", level: "אושר על ידי מנהל", waitTime: estimate.waitTime ?? "",
  }, "המחירים נלקחו מההערכה שהבוט שלח.");
  await db.delete(priceBotLookups).where(eq(priceBotLookups.id, request.id));
  publish(["requests"]);
  return reply;
}

/** A manager's full price message: add the route, or update it when it already exists. */
async function saveRouteFromPriceMessage(adminId: number, from: string, pasted: NonNullable<ReturnType<typeof parsePriceMessage>>, footer = "המחירים נלקחו מההודעה ששלחת.") {
  const [origin, destination] = pasted.name.split("⇔").map((part) => part.trim());
  const draft = await buildRouteDraft(origin, destination, pasted.priceMatrix[0], pasted.priceMatrix[1]);
  const fields = {
    price: String(pasted.priceMatrix[0]), priceMatrix: pasted.priceMatrix,
    distance: pasted.distance || draft.distance, duration: pasted.duration || draft.duration,
    level: pasted.level || draft.level, waitTime: pasted.waitTime || draft.waitTime,
  };
  let row;
  if (draft.existing) {
    [row] = await db.update(priceBotProducts).set(fields).where(eq(priceBotProducts.id, draft.existing.id)).returning();
    void audit(null, "product.update", { type: "product", id: row.id }, { label: row.name, priceMatrix: row.priceMatrix, via: "whatsapp-reply", by: normalizePhone(from) }, null);
  } else {
    [row] = await db.insert(priceBotProducts).values({
      name: draft.name, currency: "ILS", aliases: draft.aliases, active: true, subtitle: "", notes: "", sections: [], ...fields,
    }).returning();
    void audit(null, "product.create", { type: "product", id: row.id }, { label: row.name, priceMatrix: row.priceMatrix, via: "whatsapp-reply", by: normalizePhone(from) }, null);
  }
  publish(["catalog"]);
  logger.info({ adminId, route: row.name, priceMatrix: row.priceMatrix, updated: Boolean(draft.existing) }, "Route saved from WhatsApp price message");
  return routeSavedReply(row, draft.existing ? "עודכן במחירון" : "נוסף למחירון", footer);
}

function routeSavedReply(row: typeof priceBotProducts.$inferSelect, action: string, footer: string) {
  const [regular, regularSides, small, smallSides, roomy, roomySides, sienna, siennaSides] = row.priceMatrix;
  return [
    `✅ *${action}: ${row.name}*`,
    "",
    row.distance ? `🛤️ מרחק: ${row.distance}` : undefined,
    row.duration ? `⌚️ זמן: ${row.duration}` : undefined,
    row.level ? `🧾 סוג מחירון: ${row.level}` : undefined,
    `🚗 4 מק': ₪${regular} · צדדים ₪${regularSides}`,
    `🚙 6 מק' קטן: ₪${small} · צדדים ₪${smallSides}`,
    `🚐 6 מק' מרווח: ₪${roomy} · צדדים ₪${roomySides}`,
    `🚌 7 מק': ₪${sienna} · צדדים ₪${siennaSides}`,
    row.waitTime ? `⏳ המתנה בצדדים: ${row.waitTime}` : undefined,
    "",
    footer,
  ].filter((line) => line !== undefined).join("\n");
}

async function workspaceMembers(adminId: number) {
  return db.select({ phone: priceBotAdmins.phone }).from(priceBotAdmins)
    .where(and(eq(priceBotAdmins.active, true), or(eq(priceBotAdmins.id, adminId), eq(priceBotAdmins.whatsappOwnerId, adminId))));
}

export async function captureSurgeQuote({ adminId, chatId, body, isGroup, sentAt }: IncomingWhatsAppMessage) {
  // The quote parser only accepts two-to-four-digit prices. Avoid a database
  // lookup for ordinary group chatter and price requests without an amount.
  if (!isGroup || !Number.isFinite(sentAt) || !/[1-9]\d{1,3}/u.test(body)) return;
  const [settings] = await db.select().from(priceBotSurgeSettings).where(eq(priceBotSurgeSettings.adminId, adminId));
  const timestamp = sentAt!;
  if (!settings?.active || !settings.groupIdentifiers.includes(chatId) || timestamp < settings.startedAt.getTime()
    || timestamp < Date.now() - 5 * 60_000 || timestamp > Date.now() + 2 * 60_000) return;
  const [products, abbreviations] = await Promise.all([
    db.select().from(priceBotProducts).where(eq(priceBotProducts.active, true)),
    db.select({ shortcut: priceBotAbbreviations.shortcut, expansion: priceBotAbbreviations.expansion }).from(priceBotAbbreviations),
  ]);
  const knownPlaces = catalogPlaceNames(products, abbreviations);
  const matchedQuotes = parseSurgeQuotes(body, knownPlaces).flatMap((quote) => {
    const product = matchSurgeProduct(quote, products, abbreviations);
    const directionKey = surgeDirectionKey(quote, abbreviations);
    return product?.currency === "ILS" && directionKey ? [{ quote, product, directionKey }] : [];
  });
  if (!matchedQuotes.length) return;
  const observedAt = new Date(timestamp);
  const recorded = await db.transaction(async (tx) => {
    const [locked] = await tx.select().from(priceBotSurgeSettings)
      .where(eq(priceBotSurgeSettings.adminId, adminId)).for("update");
    if (!locked?.active || !locked.groupIdentifiers.includes(chatId) || timestamp < locked.startedAt.getTime()) return false;
    for (const { quote, product, directionKey } of matchedQuotes) {
      // A newer regular-price quote supersedes a surge too; its expired row also
      // prevents delayed older surge messages from reactivating that price.
      const expiresAt = isSurgeAboveCatalog(quote, product)
        ? new Date(timestamp + surgeLifetimeMs) : new Date();
      await tx.insert(priceBotSurgeOffers).values({
        adminId, productId: product.id, price: quote.price,
        vehicleType: quote.vehicleType, extraPassenger: quote.extraPassenger, groupIdentifier: chatId,
        directionKey, quotedRoute: `${quote.origin} → ${quote.destination}`,
        observedAt, expiresAt,
      }).onConflictDoUpdate({
        target: [priceBotSurgeOffers.adminId, priceBotSurgeOffers.productId, priceBotSurgeOffers.vehicleType, priceBotSurgeOffers.extraPassenger, priceBotSurgeOffers.directionKey],
        set: { price: quote.price, quotedRoute: `${quote.origin} → ${quote.destination}`, groupIdentifier: chatId, observedAt, expiresAt },
        setWhere: sql`${priceBotSurgeOffers.observedAt} < ${observedAt}`,
      });
    }
    return true;
  });
  if (recorded) publish(["surge"]);
  const surges = recorded ? matchedQuotes.filter(({ quote, product }) => isSurgeAboveCatalog(quote, product)) : [];
  if (surges.length) {
    const { quote } = surges[0];
    void notifyWorkspace(adminId, "surge", {
      title: "מחיר עומס חדש",
      body: `${quote.origin} ← ${quote.destination} · ₪${quote.price}${surges.length > 1 ? ` (+${surges.length - 1} נוספים)` : ""}`,
      data: { screen: "surge" },
    });
  }
}

export async function currentSurgeOffers(
  adminId: number,
  product: typeof priceBotProducts.$inferSelect,
  route: { origin: string; destination: string } | null,
  abbreviations: readonly { shortcut: string; expansion: string }[],
) {
  if (!route) return [];
  const now = new Date();
  // Read settings and offers in one fresh database snapshot; never cache a
  // manager's active state or prices, and avoid a second round trip per reply.
  const rows = await db.select({ offer: priceBotSurgeOffers }).from(priceBotSurgeOffers)
    .innerJoin(priceBotSurgeSettings, eq(priceBotSurgeSettings.adminId, priceBotSurgeOffers.adminId)).where(and(
    eq(priceBotSurgeSettings.active, true),
    eq(priceBotSurgeOffers.adminId, adminId), eq(priceBotSurgeOffers.productId, product.id),
    gt(priceBotSurgeOffers.expiresAt, now), gt(priceBotSurgeOffers.observedAt, priceBotSurgeSettings.startedAt),
  ));
  return rows.map((row) => row.offer).filter((offer) => matchesSurgeDirection(offer, route, abbreviations)
    && isSurgeActiveAt(offer, now) && isSurgeAboveCatalog(offer, product))
    .map((offer) => ({ ...offer, expiresAt: surgeEffectiveExpiry(offer) }));
}

export async function processPriceBotMessage({
  adminId,
  from,
  chatId = from,
  body,
  isGroup = false,
  notifyAdmins = true,
  alwaysActive = false,
}: Pick<IncomingWhatsAppMessage, "adminId" | "from" | "chatId" | "body"> & Partial<Pick<IncomingWhatsAppMessage, "isGroup">> & {
  notifyAdmins?: boolean;
  /** Channels without a targets list (Telegram): the bot answers in every chat it is in. */
  alwaysActive?: boolean;
}) {
  const message = body.trim();
  const groupPriceQuery = /^מ\s+.+/u.test(message);
  let isDeliveryQuery = false;
  let deliveryWithoutPrice: string | null = null;
  if (isGroup && !groupPriceQuery) {
    return { matched: false, responseText: "", shouldReply: false };
  }
  const [targets, admin] = await Promise.all([
    db.select().from(priceBotTargets).where(and(eq(priceBotTargets.active, true), eq(priceBotTargets.adminId, adminId))),
    db.select().from(priceBotAdmins).where(and(eq(priceBotAdmins.id, adminId), eq(priceBotAdmins.active, true))).then((rows) => rows[0]),
  ]);
  const target = alwaysActive || targets.find((row) => normalizeIdentifier(row.identifier, row.kind) === normalizeIdentifier(chatId, isGroup ? "group" : "contact"));
  let responseText = "";
  let matched = false;
  let localRouteWithoutPrice = false;
  let estimate: { name: string; distanceKm: number; priceMatrix: number[]; waitTime?: string } | null = null;
  const header = messageHeader(admin);
  const credit = messageCredit(admin);
  const billingAmount = parseBillingAmount(message);
  if (!target) {
    responseText = "הבוט אינו פעיל בשיחה זו.";
  } else if (message === "ניהול") {
    const admins = await workspaceMembers(adminId);
    const senderIsAdmin = admins.some((row) => normalizePhone(row.phone) === normalizePhone(from));
    responseText = senderIsAdmin ? "הגישה לממשק הניהול מאושרת. פתח/י את קישור הניהול המאובטח שלך." : "אין הרשאת ניהול למספר זה.";
    matched = senderIsAdmin;
  } else if (billingAmount !== null) {
    matched = true;
    responseText = formatBillingCalculation(billingAmount);
  } else if (/^מ\s+לפי\s+שעה$/u.test(message)) {
    matched = true;
    responseText = formatHourlyPricingResponse(header, credit);
  } else if (/^מ\s+תוספות$/u.test(message)) {
    matched = true;
    responseText = formatExtrasResponse(header, credit);
  } else if ((isDeliveryQuery = /^מ\s+משלוח(?:ים)?(?:\s|$)/u.test(message))) {
    // "מ משלוח בב ים": the delivery price list of the route (bag, trunk, special = ride price).
    const query = message.replace(/^מ\s+משלוח(?:ים)?/u, "").trim();
    if (!query) {
      responseText = "למחיר משלוח שלח/י: מ משלוח [מוצא] [יעד] — למשל: מ משלוח בב ים";
      matched = true;
    } else {
      const prices = await findDeliveryPrices(query);
      // No delivery price yet: show the request on the deliveries page for the manager.
      if (!prices.envelope && !prices.trunk) {
        deliveryWithoutPrice = query;
        void recordDeliveryRequest(query, from).catch((error) => logger.warn({ err: error }, "Could not record delivery request"));
      }
      if (prices.name && (prices.envelope || prices.trunk || prices.special)) {
        matched = true;
        responseText = formatDeliveryResponse(prices, header, credit);
      } else {
        responseText = `📦 לא מצאתי מחיר משלוח ל"${query}". הבקשה הועברה לטיפול.`;
      }
    }
  } else if (message.startsWith("מ")) {
    const query = message.slice(1).trim();
    if (!query) {
      responseText = "לבדיקת מחיר שלח/י: מ [שם המוצר או המסלול]";
    } else {
      const [allProducts, abbreviations] = await Promise.all([
        db.select().from(priceBotProducts),
        db.select({
          shortcut: priceBotAbbreviations.shortcut,
          expansion: priceBotAbbreviations.expansion,
        }).from(priceBotAbbreviations),
      ]);
      const products = allProducts.filter((product) => product.active);
      const knownPlaces = [...allProducts.flatMap((product) => product.aliases), ...abbreviations.map((row) => row.shortcut)];
      const rawRoute = parseUnlistedRoute(query, knownPlaces);
      const expand = (value: string) => expandCustomAbbreviations(value, abbreviations);
      const expandedQuery = expand(query);
      const route = rawRoute ? { origin: expand(rawRoute.origin), destination: expand(rawRoute.destination) } : null;
      const singleShortcut = abbreviations.some((row) =>
        normalizeSearchText(row.shortcut) === normalizeSearchText(query));
      const result = singleShortcut ? { kind: "needs_route" as const }
        : findClosestProduct(products, expandedQuery, !route);
      if (result?.kind === "match") {
        matched = true;
        // Surge direction uses the full place list (route endpoints too), so a lookup
        // typed with multi-word city names finds live surge prices. Matching and
        // spelling correction above are unchanged.
        const surgeRawRoute = rawRoute ?? parseUnlistedRoute(query, catalogPlaceNames(allProducts, abbreviations));
        const surgeRoute = surgeRawRoute ? { origin: expand(surgeRawRoute.origin), destination: expand(surgeRawRoute.destination) } : null;
        const surges = !result.corrected ? await currentSurgeOffers(adminId, result.product, surgeRoute, abbreviations) : [];
        const surgeText = sortSurgeOffers(surges).map((offer) => {
          const clock = (date: Date) => date.toLocaleTimeString("he-IL", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Jerusalem" });
          const vehicle = {
            regular: "רכב רגיל · 4 מקומות",
            small_minivan: "מיניק · 6 מקומות קטן",
            roomy_six: "6 מקומות מרווח",
            sienna: "סייאנה / סיינה · 7 מקומות",
          }[offer.vehicleType] ?? "סוג רכב לא מזוהה";
          return `🔥 *מחיר מעודכן בזמן אמת · ${vehicle}: ${formatSurgePrice(offer)}*\nכיוון העומס: ${offer.quotedRoute}.\nמחיר עומס זמני מקבוצה · נקלט ב־${clock(offer.observedAt)} · בתוקף עד ${clock(offer.expiresAt)}.`;
        }).join("\n\n");
        responseText = `${result.corrected ? `אולי התכוונת ל־${result.product.name}?\n` : ""}${surgeText
          ? `${surgeText}\nהמחירון הקבוע מופיע להלן:\n\n` : ""}${formatProductResponse(result.product, header, credit)}`;
      } else if (result?.kind === "needs_route") {
        responseText = "כדי לקבל מחיר מדויק כתבו מוצא ויעד מלאים, למשל: מ אופקים באר שבע.";
      } else if (result?.kind === "ambiguous") {
        responseText = `מצאתי כמה מסלולים אפשריים:\n${result.suggestions.map((name) => `• ${name}`).join("\n")}\n\nכתבו את המוצא והיעד המלאים כדי שאציג מחיר מדויק.`;
      } else {
        const queryVariants = normalizedSearchVariants(expandedQuery);
        const alreadySaved = allProducts.some((product) => [product.name, ...product.aliases].some((candidate) =>
          normalizedSearchVariants(candidate).some((variant) => queryVariants.includes(variant)),
        ));
        if (alreadySaved) {
          responseText = `המסלול "${query}" כבר שמור במחירון, אך אינו זמין כרגע. הבקשה נשמרה במערכת הניהול לבדיקה.`;
        } else {
          if (!route) {
            responseText = `לא מצאתי מחיר עבור "${query}". להערכת מחיר ציינו מוצא ויעד עם ⇔ ביניהם, למשל: מ פתח תקווה ⇔ תל אביב. הבקשה נשמרה במערכת הניהול.`;
          } else if (requiresManualCatalogPrice(route.origin, route.destination)) {
            responseText = `המסלול "${query}" ממתין להשלמת המחיר במחירון. לא אחשב לו מחיר לפי ק״מ; הבקשה נשמרה למנהלים לבדיקה.`;
          } else if (isIntraCityRoute(route.origin, route.destination, knownPlaces)) {
            localRouteWithoutPrice = true;
            responseText = `אין כרגע מחיר במחירון עבור "${query}". אין שירות לחישוב מחיר לפי ק״מ בתוך העיר. למחיר של מסלול פנימי מדויק, כתבו מוצא ויעד; הבקשה נשמרה למנהלים לבדיקה.`;
          } else if (!resolveRouteAddresses(route.origin, route.destination)) {
            responseText = `לא מצאתי מחיר עבור "${query}". שם אחד המקומות אינו חד־משמעי; כתבו אותו במלואו (למשל: קרית גת במקום גת, או רמות ירושלים במקום רמות). הבקשה נשמרה למנהלים לבדיקה.`;
          } else {
            try {
              const reference = estimateReferenceRoute(route.origin, route.destination);
              const distance = await drivingDistanceKm(reference.origin, reference.destination);
              const matrix = distance?.kind === "intercity" ? estimatedPriceMatrix(distance.distanceKm, products) : null;
              if (distance?.kind === "intercity" && matrix) {
                const waitTime = estimatedWaitTime(matrix[0], products);
                estimate = { name: `${route.origin} ⇔ ${route.destination}`, distanceKm: distance.distanceKm, priceMatrix: matrix, ...(waitTime ? { waitTime } : {}) };
                responseText = formatRouteEstimate(route.origin, route.destination, distance.distanceKm, matrix, waitTime);
              } else if (distance?.kind === "not_intercity") {
                responseText = `אין כרגע מחיר במחירון עבור "${query}". לא ניתן להעריך מחיר לפי ק״מ למסלול הזה. כתבו מוצא ויעד מדויקים לקבלת מחיר מהמחירון; הבקשה נשמרה למנהלים לבדיקה.`;
              } else {
                responseText = `לא מצאתי מחיר עבור "${query}" ולא הצלחתי לבדוק מרחק נסיעה כעת. הבקשה נשמרה במערכת הניהול להוספת מחיר.`;
              }
            } catch (error) {
              logger.warn({ err: error }, "Unable to calculate unlisted route estimate");
              responseText = `לא מצאתי מחיר עבור "${query}" ולא הצלחתי לבדוק מרחק נסיעה כעת. הבקשה נשמרה במערכת הניהול להוספת מחיר.`;
            }
          }
        }
      }
    }
  } else responseText = "לבדיקת מחיר שלח/י: מ [מסלול]";
  await db.insert(priceBotLookups).values({ adminId, from, body, matched, estimate });
  // A price question changes requests and stats, not the routes: don't make every open
  // website and app reload the whole catalog after each bot reply (it made typing lag).
  publish(["requests"]);
  if (target && notifyAdmins && !matched && billingAmount === null && /^מ\s*\S/u.test(message)) {
    void notifyWorkspace(adminId, "lookups", {
      title: "בקשת מחיר חדשה",
      body: `${message.slice(1).trim()} · ${estimate ? "הערכה מוכנה לאישור" : "אין מחיר במחירון"}`,
      data: { screen: "requests" },
    });
  }
  // Every price question the catalog cannot answer reaches the managers — also when the
  // bot answered with a Google Maps estimate, so they can confirm it or set the price.
  // A delivery request without delivery prices: its own notification, answered with the prices.
  if (target && notifyAdmins && deliveryWithoutPrice && groupPriceQuery) {
    const notification = `📦 *משלוח*\n${deliveryNotificationTitle}\nמסלול: ${deliveryWithoutPrice}\nמאת: ${from}\nהבקשה ממתינה בעמוד "משלוחים" באתר.\n\n💡 *להוספה:* השב/י להודעה הזו עם מחיר שקית / מעטפה, ואפשר גם פגאז' (למשל: 80 120). הספיישל הוא מחיר הנסיעה.`;
    void priceRequestRecipients(adminId)
      .then((phones) => Promise.all(phones.map((phone) => whatsappWeb.sendMessageToPhone(adminId, phone, notification))))
      .catch((error) => logger.warn({ err: error, adminId }, "Unable to notify managers of delivery request"));
  }
  if (target && notifyAdmins && !matched && groupPriceQuery && !isDeliveryQuery) {
    const [estimateRegular, estimateSides] = estimate?.priceMatrix ?? [];
    const status = estimate
      ? `הבוט שלח הערכת מחיר בלבד: 4 מק' ₪${estimateRegular} · צדדים ₪${estimateSides} (${estimate.distanceKm.toLocaleString("he-IL", { maximumFractionDigits: 1 })} ק״מ).`
      : localRouteWithoutPrice ? "נסיעה בתוך העיר — לא נשלחה הערכת מפות." : "לא נשלחה הערכת מחיר.";
    const howTo = estimate
      ? "💡 *להוספה למחירון:* השב/י להודעה הזו עם *אשר* כדי לשמור את ההערכה, או עם המחיר לרכב רגיל ואפשר גם צדדים (למשל: 120 220), או עם הודעת מחיר מלאה של הבוט."
      : "💡 *להוספה למחירון:* השב/י להודעה הזו עם המחיר לרכב רגיל, ואפשר גם צדדים (למשל: 120 220) — או עם הודעת מחיר מלאה של הבוט.";
    const notification = `🚖 *נסיעה*\n${noPriceNotificationTitle}\nמסלול: ${body.trim()}\nמאת: ${from}\n${status}\nהבקשה ממתינה באתר הניהול.\n\n${howTo}`;
    void priceRequestRecipients(adminId)
      .then((phones) => Promise.all(phones.map((phone) =>
        whatsappWeb.sendMessageToPhone(adminId, phone, notification),
      ))).then((delivered) => {
      if (delivered.some((success) => !success)) {
        logger.warn({ adminId }, "Some price request notifications could not be delivered; request remains in dashboard");
      }
    }).catch((error) => logger.warn({ err: error, adminId }, "Unable to notify managers of price request"));
  }
  return { matched, responseText, shouldReply: Boolean(target) };
}

// Connection problems and changes go to the activity log; the owner sees them as alerts.
whatsappWeb.onEvent((event) => {
  const action = {
    connected: "whatsapp.connected", disconnected: "whatsapp.disconnected", logged_out: "whatsapp.logged_out",
    replaced: "whatsapp.replaced", code_expired: "whatsapp.code_expired", error: "whatsapp.error",
  }[event.type];
  void audit(null, action, { type: "workspace", id: event.adminId }, {
    ...(event.detail ? { detail: event.detail } : {}), ...(event.phoneNumber ? { phoneNumber: event.phoneNumber } : {}),
  }, null);
  pushWhatsAppEvent(event.adminId, event.type);
  publish(["whatsapp"]);
});

// Phone alerts for the bot's WhatsApp. Short reconnects (network blips) stay silent:
// a "disconnected" alert is only sent if the link is still down a few minutes later.
const whatsappAlertDelayMs = 3 * 60_000;
const pendingWhatsAppAlerts = new Map<number, NodeJS.Timeout>();
const alertedWorkspaces = new Set<number>();
function pushWhatsAppEvent(adminId: number, type: string) {
  const alert = () => {
    alertedWorkspaces.add(adminId);
    void notifyWorkspace(adminId, "whatsapp", {
      title: "WhatsApp של הבוט לא מחובר",
      body: type === "logged_out" || type === "replaced"
        ? "החיבור נותק מהטלפון. יש לחבר מחדש כדי שהבוט ימשיך לענות."
        : "הבוט לא עונה כרגע. בדקו את החיבור באפליקציה.",
      data: { screen: "whatsapp" },
    });
  };
  if (type === "connected") {
    clearTimeout(pendingWhatsAppAlerts.get(adminId));
    pendingWhatsAppAlerts.delete(adminId);
    if (alertedWorkspaces.delete(adminId)) {
      void notifyWorkspace(adminId, "whatsapp", { title: "WhatsApp חובר מחדש", body: "הבוט חזר לענות.", data: { screen: "whatsapp" } });
    }
  } else if (type === "logged_out" || type === "replaced") {
    clearTimeout(pendingWhatsAppAlerts.get(adminId));
    pendingWhatsAppAlerts.delete(adminId);
    alert();
  } else if (type === "disconnected" && !pendingWhatsAppAlerts.has(adminId) && !alertedWorkspaces.has(adminId)) {
    const timer = setTimeout(() => {
      pendingWhatsAppAlerts.delete(adminId);
      if (!whatsappWeb.connectedAdminIds().includes(adminId)) alert();
    }, whatsappAlertDelayMs);
    timer.unref();
    pendingWhatsAppAlerts.set(adminId, timer);
  }
}

// After a restart WhatsApp delivers everything that arrived meanwhile at once.
// Handle at most a few messages at a time (the database pool stays free for the
// website), and retry a message once if the database was momentarily unreachable.
const maxParallelMessages = 4;
let runningMessages = 0;
const waitingMessages: (() => void)[] = [];
async function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  if (runningMessages >= maxParallelMessages) await new Promise<void>((resolve) => waitingMessages.push(resolve));
  runningMessages += 1;
  try {
    return await work();
  } finally {
    runningMessages -= 1;
    waitingMessages.shift()?.();
  }
}
const isDatabaseBusy = (error: unknown) => /timeout exceeded when trying to connect|Connection terminated|ECONNRESET|too many clients/i.test(String((error as { message?: string })?.message ?? error) + String((error as { cause?: { message?: string } })?.cause?.message ?? ""));

whatsappWeb.registerMessageHandler((message) => oneAtATime(async () => {
  const handle = async () => {
    if (message.isGroup) await captureSurgeQuote(message);
    if (message.isHistory) return null;
    if (!message.isGroup && message.quotedText) {
      const added = await addRouteFromNotificationReply(message.adminId, message.from, message.body, message.quotedText);
      if (added) return { responseText: added };
    }
    const result = await processPriceBotMessage(message);
    return result.shouldReply ? result : null;
  };
  try {
    return await handle();
  } catch (error) {
    if (!isDatabaseBusy(error)) throw error;
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    return handle();
  }
}));

export const priceBotReady: Promise<void> = (async () => {
  await migrationsReady;
  // One-time, idempotent repair of products saved with "₪" by the old web forms.
  await db.update(priceBotProducts).set({ currency: "ILS" })
    .where(sql`trim(${priceBotProducts.currency}) in ('₪', 'ils', 'nis', 'NIS', 'ש"ח', 'ש״ח', 'שח', 'שקל')`);
  // Idempotent: remove WhatsApp signature links (wa.me/…) that came in with pasted price messages.
  const withLinks = await db.select().from(priceBotProducts)
    .where(sql`${priceBotProducts}::text ~* '(wa\\.me|api\\.whatsapp\\.com)/'`);
  for (const product of withLinks) {
    const clean = stripProductLinks(product);
    await db.update(priceBotProducts).set({
      name: clean.name, subtitle: clean.subtitle, notes: clean.notes, distance: clean.distance, duration: clean.duration,
      level: clean.level, waitTime: clean.waitTime, aliases: clean.aliases, sections: clean.sections,
    }).where(eq(priceBotProducts.id, product.id));
  }
  if (withLinks.length) logger.info({ products: withLinks.map((product) => product.name) }, "Removed WhatsApp links from catalog products");
  const owner = await getOrCreateOwnerAdmin();
  const initialCode = process.env.OWNER_INITIAL_CODE?.trim();
  if (!owner.codeHash && initialCode) {
    if (validCode(initialCode)) {
      await db.update(priceBotAdmins).set({ codeHash: await hashCode(initialCode) })
        .where(and(eq(priceBotAdmins.id, owner.id), sql`${priceBotAdmins.codeHash} is null`));
      logger.info("Owner code set from OWNER_INITIAL_CODE; remove the variable now");
    } else {
      logger.warn("OWNER_INITIAL_CODE must be 4-8 digits; ignored");
    }
  }
  // Forgotten owner code: set OWNER_RESET_CODE in the hosting variables, restart,
  // sign in, then remove the variable. Overwrites the owner's personal code.
  const resetCode = process.env.OWNER_RESET_CODE?.trim();
  if (resetCode) {
    if (validCode(resetCode)) {
      await db.update(priceBotAdmins).set({ codeHash: await hashCode(resetCode), active: true }).where(eq(priceBotAdmins.id, owner.id));
      void audit(null, "auth.owner_code_reset", { type: "user", id: owner.id }, { via: "OWNER_RESET_CODE" }, null);
      logger.warn("Owner code reset from OWNER_RESET_CODE; remove the variable now");
    } else {
      logger.warn("OWNER_RESET_CODE must be 4-8 digits; ignored");
    }
  }
  const admins = await db.select().from(priceBotAdmins).where(and(eq(priceBotAdmins.active, true), isNull(priceBotAdmins.whatsappOwnerId)));
  await Promise.all(admins.map((admin) => whatsappWeb.getStatus(admin.id, admin.id === owner.id)));
  // Support overview (no phone numbers): which account owns which WhatsApp connection.
  const everyone = await db.select().from(priceBotAdmins);
  logger.info({
    ownerId: owner.id,
    accounts: everyone.map((admin) => ({ id: admin.id, label: admin.label, role: admin.role, active: admin.active, sharesWhatsAppOf: admin.whatsappOwnerId, hasEmail: Boolean(admin.email) })),
  }, "Accounts overview");
  setTimeout(() => logger.info({ connectedWorkspaces: whatsappWeb.connectedAdminIds() }, "Connected WhatsApp workspaces"), 30_000).unref();
  // Telegram (if TELEGRAM_BOT_TOKEN is set): same bot, answering for the owner's workspace.
  void telegramBot.start(async (message) => {
    const result = await processPriceBotMessage({
      adminId: owner.id, from: message.from, chatId: message.chatId, body: message.body, isGroup: message.isGroup, alwaysActive: true,
    });
    return result.shouldReply && result.responseText ? result.responseText : null;
  }, { workspaceId: owner.id });
})().catch((error) => logger.error({ err: error }, "Unable to initialize administrator WhatsApp sessions"));

// --- Reminders: a "no price" notification nobody answered within 24 hours is sent again ---

const reminderHeader = "🔔 *תזכורת — לא נענה 24 שעות*";

async function sendReminder(adminId: number, text: string) {
  const phones = await priceRequestRecipients(adminId);
  await Promise.all(phones.map((phone) => whatsappWeb.sendMessageToPhone(adminId, phone, text)));
}

/**
 * Once per request: rides still without a catalog price and deliveries still without
 * delivery prices, asked 24–48 hours ago (older ones are not sent, so nothing floods).
 * The reminder keeps the original title, so replying to it with the price still works.
 */
export async function remindUnansweredPriceRequests(now = new Date()) {
  const from = new Date(now.getTime() - 48 * 3_600_000);
  const until = new Date(now.getTime() - 24 * 3_600_000);
  const [lookups, products, abbreviations] = await Promise.all([
    db.select().from(priceBotLookups).where(and(
      eq(priceBotLookups.matched, false), isNull(priceBotLookups.remindedAt),
      gte(priceBotLookups.createdAt, from), lte(priceBotLookups.createdAt, until),
    )),
    db.select().from(priceBotProducts),
    db.select({ shortcut: priceBotAbbreviations.shortcut, expansion: priceBotAbbreviations.expansion }).from(priceBotAbbreviations),
  ]);
  const active = products.filter((product) => product.active);
  const groups = new Map<string, typeof lookups>();
  for (const lookup of lookups) {
    const text = lookup.body.trim();
    if (!lookup.adminId || !/^מ\s+\S/u.test(text) || /^מ\s+משלוח/u.test(text)) continue;
    const key = `${lookup.adminId}:${normalizeSearchText(text)}`;
    groups.set(key, [...(groups.get(key) ?? []), lookup]);
  }
  let sent = 0;
  for (const rows of groups.values()) {
    const [first] = rows;
    const query = expandCustomAbbreviations(first.body.trim().replace(/^מ\s*/u, ""), abbreviations);
    const found = findClosestProduct(active, query, false);
    const answered = found?.kind === "match" && !found.corrected;
    if (!answered && sent < 15) {
      const [regular, sides] = first.estimate?.priceMatrix ?? [];
      const status = first.estimate ? `הבוט שלח הערכת מחיר בלבד: 4 מק' ₪${regular} · צדדים ₪${sides}.` : "לא נשלחה הערכת מחיר.";
      const text = `${reminderHeader}\n🚖 *נסיעה*\n${noPriceNotificationTitle}\nמסלול: ${first.body.trim()}\nמאת: ${first.from}${rows.length > 1 ? ` (ועוד ${rows.length - 1} בקשות)` : ""}\n${status}\n\n💡 *להוספה למחירון:* השב/י להודעה הזו עם המחיר לרכב רגיל, ואפשר גם צדדים (למשל: 120 220)${first.estimate ? ", או *אשר* כדי לשמור את ההערכה" : ""}.`;
      await sendReminder(first.adminId!, text).catch((error) => logger.warn({ err: error }, "Price request reminder failed"));
      sent += 1;
    }
    await db.update(priceBotLookups).set({ remindedAt: now }).where(inArray(priceBotLookups.id, rows.map((row) => row.id)));
  }
  // Deliveries asked in the bot and still without delivery prices.
  const deliveries = await db.select().from(priceBotDeliveries).where(and(
    eq(priceBotDeliveries.pending, true), isNull(priceBotDeliveries.remindedAt),
    gte(priceBotDeliveries.createdAt, from), lte(priceBotDeliveries.createdAt, until),
  ));
  const workspace = Number(process.env.PRICE_API_ADMIN_ID ?? 1);
  for (const delivery of deliveries) {
    if (!delivery.sourceNote.startsWith("ביקשו בבוט")) continue;
    if (!delivery.envelopePrice && !delivery.trunkPrice && sent < 15) {
      const text = `${reminderHeader}\n📦 *משלוח*\n${deliveryNotificationTitle}\nמסלול: ${delivery.aliases[0] ?? delivery.name}\n${delivery.sourceNote}\n\n💡 *להוספה:* השב/י להודעה הזו עם מחיר שקית / מעטפה, ואפשר גם פגאז' (למשל: 80 120). הספיישל הוא מחיר הנסיעה.`;
      await sendReminder(workspace, text).catch((error) => logger.warn({ err: error }, "Delivery request reminder failed"));
      sent += 1;
    }
    await db.update(priceBotDeliveries).set({ remindedAt: now }).where(eq(priceBotDeliveries.id, delivery.id));
  }
  if (sent) logger.info({ sent }, "Sent reminders for unanswered price requests");
}

// Hourly, starting a few minutes after start-up (after WhatsApp is connected).
setTimeout(() => {
  const run = () => void remindUnansweredPriceRequests().catch((error) => logger.warn({ err: error }, "Price request reminders failed"));
  run();
  setInterval(run, 60 * 60_000).unref?.();
}, 5 * 60_000).unref?.();
