import { integer, sqliteTable, text, unique } from "drizzle-orm/sqlite-core";
import { sites } from "./sites.js";

export const routeTemplates = sqliteTable(
  "route_templates",
  {
    id: text("id").primaryKey(),
    siteId: text("site_id")
      .notNull()
      .references(() => sites.id, { onDelete: "cascade" }),
    pattern: text("pattern").notNull(),
    sampleUrl: text("sample_url").notNull(),
    requiresAuth: integer("requires_auth").notNull().default(0),
    lastCrawledAt: text("last_crawled_at"),
  },
  (table) => [unique("uq_route_templates_site_pattern").on(table.siteId, table.pattern)],
);

export type ERouteTemplate = typeof routeTemplates.$inferSelect;
export type ERouteTemplateInsert = typeof routeTemplates.$inferInsert;
