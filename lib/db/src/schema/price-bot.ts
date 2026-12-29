import {
  type AnyPgColumn,
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  serial,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";

export const priceBotProducts = pgTable("price_bot_products", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  price: numeric("price", { precision: 10, scale: 2 }).notNull(),
  currency: text("currency").notNull().default("ILS"),
  aliases: text("aliases").array().notNull().default([]),
  distance: text("distance").notNull().default(""),
  duration: text("duration").notNull().default(""),
  level: text("level").notNull().default(""),
  priceMatrix: jsonb("price_matrix").$type<number[]>().notNull().default([]),
  waitTime: text("wait_time").notNull().default(""),
  active: boolean("active").notNull().default(true),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  /** Line under the route name, e.g. "רמת החייל". */
  subtitle: text("subtitle").notNull().default(""),
  /** "📝 הערות" at the end of the bot's reply (may hold several lines). */
  notes: text("notes").notNull().default(""),
  /** More price blocks in the same reply, e.g. other neighborhoods of the same route. */
  sections: jsonb("sections").$type<PriceSection[]>().notNull().default([]),
});

export type PriceSection = {
  title: string; subtitle?: string; distance?: string; duration?: string; level?: string;
  priceMatrix: number[]; waitTime?: string;
};

export const priceBotAdmins = pgTable("price_bot_admins", {
  id: serial("id").primaryKey(),
  phone: text("phone").notNull().unique(),
  label: text("label").notNull().default("מנהל"),
  role: text("role").notNull().default("admin"),
  active: boolean("active").notNull().default(true),
  codeHash: text("code_hash"),
  addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
  // --- accounts & permissions (migration 0001) ---
  email: text("email").unique(),
  permissions: text("permissions").array().notNull().default([]),
  /** Set when this user works on another user's WhatsApp connection (no QR of their own). */
  whatsappOwnerId: integer("whatsapp_owner_id").references((): AnyPgColumn => priceBotAdmins.id, { onDelete: "set null" }),
  invitedAt: timestamp("invited_at", { withTimezone: true }),
  lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
});

export const priceBotTargets = pgTable("price_bot_targets", {
  id: serial("id").primaryKey(),
  adminId: integer("admin_id").references(() => priceBotAdmins.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  identifier: text("identifier").notNull(),
  label: text("label").notNull(),
  active: boolean("active").notNull().default(true),
  addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [unique("price_bot_targets_admin_identifier_unique").on(table.adminId, table.identifier)]);

export const priceBotLookups = pgTable("price_bot_lookups", {
  id: serial("id").primaryKey(),
  adminId: integer("admin_id").references(() => priceBotAdmins.id, { onDelete: "cascade" }),
  from: text("from").notNull(),
  body: text("body").notNull(),
  matched: boolean("matched").notNull().default(false),
  estimate: jsonb("estimate").$type<{ name: string; distanceKm: number; priceMatrix: number[]; waitTime?: string }>(),
  /** When the managers were reminded of this unanswered request (once, after 24 hours). */
  remindedAt: timestamp("reminded_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [index("price_bot_lookups_admin_pending_idx").on(table.adminId, table.matched, table.createdAt)]);

export const insertPriceBotProductSchema = createInsertSchema(priceBotProducts);
export type PriceBotProduct = typeof priceBotProducts.$inferSelect;