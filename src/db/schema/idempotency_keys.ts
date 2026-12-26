import { sql } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { actionManifests } from "./action_manifests.js";

export const idempotencyKeys = sqliteTable("idempotency_keys", {
  key: text("key").primaryKey(),
  manifestId: text("manifest_id")
    .notNull()
    .references(() => actionManifests.id),
  requestHash: text("request_hash").notNull(),
  status: text("status", {
    enum: ["in_progress", "completed", "failed"],
  }).notNull(),
  responseJson: text("response_json"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(datetime('now'))`),
  expiresAt: text("expires_at").notNull(),
});

export type EIdempotencyKey = typeof idempotencyKeys.$inferSelect;
export type EIdempotencyKeyInsert = typeof idempotencyKeys.$inferInsert;
