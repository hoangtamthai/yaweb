import { sql } from "drizzle-orm";
import { index, integer, real, sqliteTable, text, unique } from "drizzle-orm/sqlite-core";
import { sites } from "./sites.js";

export const actionManifests = sqliteTable(
  "action_manifests",
  {
    id: text("id").primaryKey(),
    siteId: text("site_id")
      .notNull()
      .references(() => sites.id, { onDelete: "cascade" }),
    actionName: text("action_name").notNull(),
    version: integer("version").notNull(),
    sideEffect: text("side_effect", {
      enum: ["read", "write_reversible", "write_irreversible"],
    }).notNull(),
    requiresAuth: integer("requires_auth").notNull().default(0),
    status: text("status", {
      enum: ["draft", "verified", "published", "deprecated"],
    })
      .notNull()
      .default("draft"),
    inputSchema: text("input_schema").notNull(),
    executionPlan: text("execution_plan").notNull(),
    verifyRules: text("verify_rules").notNull(),
    driftScore: real("drift_score").notNull().default(0.0),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [
    unique("uq_manifests_site_action_version").on(
      table.siteId,
      table.actionName,
      table.version,
    ),
    index("idx_manifests_lookup").on(
      table.siteId,
      table.actionName,
      table.status,
    ),
  ],
);

export type EActionManifest = typeof actionManifests.$inferSelect;
export type EActionManifestInsert = typeof actionManifests.$inferInsert;
