import { sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { actionManifests } from "./action_manifests.js";

export const driftChecks = sqliteTable("drift_checks", {
  id: text("id").primaryKey(),
  manifestId: text("manifest_id")
    .notNull()
    .references(() => actionManifests.id, { onDelete: "cascade" }),
  passed: integer("passed").notNull(),
  failureReason: text("failure_reason"),
  snapshotDiff: text("snapshot_diff"),
  checkedAt: text("checked_at")
    .notNull()
    .default(sql`(datetime('now'))`),
});

export type EDriftCheck = typeof driftChecks.$inferSelect;
export type EDriftCheckInsert = typeof driftChecks.$inferInsert;
