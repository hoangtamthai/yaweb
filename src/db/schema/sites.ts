import { sql } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";

export const sites = sqliteTable("sites", {
  id: text("id").primaryKey(),
  domain: text("domain").notNull().unique(),
  displayName: text("display_name").notNull(),
  authType: text("auth_type", {
    enum: ["none", "oauth", "cookie_vault", "api_key"],
  })
    .notNull()
    .default("none"),
  status: text("status", {
    enum: ["active", "degraded", "paused"],
  })
    .notNull()
    .default("active"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(datetime('now'))`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`(datetime('now'))`),
});

export type ESite = typeof sites.$inferSelect;
export type ESiteInsert = typeof sites.$inferInsert;
