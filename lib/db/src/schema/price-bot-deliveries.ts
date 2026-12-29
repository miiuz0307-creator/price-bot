import { boolean, integer, pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";

/**
 * Delivery prices per route ("מ משלוח בב ים"): a bag/envelope and a trunk-size parcel.
 * The "special" price is not stored — it is the route's regular 4-seat ride price.
 */
export const priceBotDeliveries = pgTable("price_bot_deliveries", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  aliases: text("aliases").array().notNull().default([]),
  envelopePrice: integer("envelope_price"),
  trunkPrice: integer("trunk_price"),
  /** A fixed special price; when empty the special is the route's regular ride price. */
  specialPrice: integer("special_price"),
  /** Uploaded from a list and waiting for the manager's ✓ — the bot does not use it yet. */
  pending: boolean("pending").notNull().default(false),
  /** Where the prices came from (managers only, never sent to customers). */
  sourceNote: text("source_note").notNull().default(""),
  /** When the managers were reminded of this unanswered delivery request (once, after 24 hours). */
  remindedAt: timestamp("reminded_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  notes: text("notes").notNull().default(""),
  active: boolean("active").notNull().default(true),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type PriceBotDelivery = typeof priceBotDeliveries.$inferSelect;
