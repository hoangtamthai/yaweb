import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { actionManifests } from "./action_manifests.js";

export const executionReceipts = sqliteTable(
  "execution_receipts",
  {
    id: text("id").primaryKey(),
    manifestId: text("manifest_id")
      .notNull()
      .references(() => actionManifests.id),
    manifestVer: integer("manifest_ver").notNull(),
    idempotencyKey: text("idempotency_key"),
    actorId: text("actor_id").notNull(),
    inputHash: text("input_hash").notNull(),
    executionMode: text("execution_mode", {
      enum: ["api", "browser"],
    }).notNull(),
    verified: integer("verified").notNull(),
    verifyDetails: text("verify_details").notNull(),
    durationMs: integer("duration_ms").notNull(),
    errorMessage: text("error_message"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [
    index("idx_receipts_manifest").on(table.manifestId, table.createdAt),
  ],
);

export type EExecutionReceipt = typeof executionReceipts.$inferSelect;
export type EExecutionReceiptInsert = typeof executionReceipts.$inferInsert;
