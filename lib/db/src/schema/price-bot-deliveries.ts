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
  notes: text("notes").notNull().default(""),
  active: boolean("active").notNull().default(true),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type PriceBotDelivery = typeof priceBotDeliveries.$inferSelect;
