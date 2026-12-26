import crypto from "node:crypto";
import { and, count, desc, eq, sql } from "drizzle-orm";
import {
  deserializeManifestRow,
  parseManifest,
  serializeManifestColumns,
  type ActionManifest,
  type ActionManifestDbRow,
  type ActionManifestInput,
  type AuthType,
  type ExecutionMode,
  type ManifestStatus,
  type SiteStatus,
} from "../lib/manifest-schema.js";
import {
  IdempotencyConflictError,
  IdempotencyInProgressError,
  ManifestNotFoundError,
} from "../utils/error.js";
import { Logger } from "../utils/logger.js";
import type { DatabaseHandle } from "./client.js";
import {
  actionManifests,
  driftChecks,
  executionReceipts,
  idempotencyKeys,
  routeTemplates,
  sites,
  type EDriftCheck,
  type EExecutionReceipt,
  type EIdempotencyKey,
  type ERouteTemplate,
  type ESite,
} from "./schema/index.js";

const logger = new Logger("DB");

export interface ManifestWithSite {
  manifest: ActionManifest;
  site: ESite;
}

function toDbRow(row: typeof actionManifests.$inferSelect): ActionManifestDbRow {
  return {
    id: row.id,
    site_id: row.siteId,
    action_name: row.actionName,
    version: row.version,
    side_effect: row.sideEffect,
    requires_auth: row.requiresAuth,
    status: row.status,
    input_schema: row.inputSchema,
    execution_plan: row.executionPlan,
    verify_rules: row.verifyRules,
    drift_score: row.driftScore,
    created_at: row.createdAt,
  };
}

// ---------------- SITES ----------------

export function upsertSite(
  handle: DatabaseHandle,
  input: {
    id?: string;
    domain: string;
    displayName: string;
    authType?: AuthType;
    status?: SiteStatus;
  },
): ESite {
  const normalizedDomain = input.domain.trim().toLowerCase();
  const existing = getSiteByDomain(handle, normalizedDomain);
  if (existing) {
    handle.db
      .update(sites)
      .set({
        displayName: input.displayName,
        authType: input.authType ?? existing.authType,
        status: input.status ?? existing.status,
        updatedAt: sql`datetime('now')`,
      })
      .where(eq(sites.id, existing.id))
      .run();
    const updated = getSiteById(handle, existing.id);
    if (!updated) throw new Error(`Failed to reload site ${existing.id}`);
    return updated;
  }

  const id = input.id ?? crypto.randomUUID();
  handle.db
    .insert(sites)
    .values({
      id,
      domain: normalizedDomain,
      displayName: input.displayName,
      authType: input.authType ?? "none",
      status: input.status ?? "active",
    })
    .run();
  const created = getSiteById(handle, id);
  if (!created) throw new Error(`Failed to create site ${normalizedDomain}`);
  logger.debug(`Created site ${normalizedDomain} (${id})`);
  return created;
}

export function getSiteById(
  handle: DatabaseHandle,
  id: string,
): ESite | undefined {
  return handle.db.select().from(sites).where(eq(sites.id, id)).get();
}

export function getSiteByDomain(
  handle: DatabaseHandle,
  domain: string,
): ESite | undefined {
  return handle.db
    .select()
    .from(sites)
    .where(eq(sites.domain, domain.trim().toLowerCase()))
    .get();
}

export function listSites(handle: DatabaseHandle): ESite[] {
  return handle.db.select().from(sites).orderBy(sites.domain).all();
}

export function updateSiteStatus(
  handle: DatabaseHandle,
  siteId: string,
  status: SiteStatus,
): void {
  handle.db
    .update(sites)
    .set({
      status,
      updatedAt: sql`datetime('now')`,
    })
    .where(eq(sites.id, siteId))
    .run();
}

// ---------------- ROUTE TEMPLATES ----------------

export function upsertRouteTemplate(
  handle: DatabaseHandle,
  input: {
    id?: string;
    siteId: string;
    pattern: string;
    sampleUrl: string;
    requiresAuth?: boolean;
    lastCrawledAt?: string;
  },
): ERouteTemplate {
  const existing = handle.db
    .select()
    .from(routeTemplates)
    .where(
      and(
        eq(routeTemplates.siteId, input.siteId),
        eq(routeTemplates.pattern, input.pattern),
      ),
    )
    .get();

  const crawledAt = input.lastCrawledAt ?? new Date().toISOString();

  if (existing) {
    handle.db
      .update(routeTemplates)
      .set({
        sampleUrl: input.sampleUrl,
        requiresAuth: input.requiresAuth ? 1 : 0,
        lastCrawledAt: crawledAt,
      })
      .where(eq(routeTemplates.id, existing.id))
      .run();
    const updated = handle.db
      .select()
      .from(routeTemplates)
      .where(eq(routeTemplates.id, existing.id))
      .get();
    if (!updated) throw new Error(`Failed to update route template ${existing.id}`);
    return updated;
  }

  const id = input.id ?? crypto.randomUUID();
  handle.db
    .insert(routeTemplates)
    .values({
      id,
      siteId: input.siteId,
      pattern: input.pattern,
      sampleUrl: input.sampleUrl,
      requiresAuth: input.requiresAuth ? 1 : 0,
      lastCrawledAt: crawledAt,
    })
    .run();

  const created = handle.db
    .select()
    .from(routeTemplates)
    .where(eq(routeTemplates.id, id))
    .get();
  if (!created) throw new Error(`Failed to create route template ${input.pattern}`);
  return created;
}

export function listRouteTemplatesBySite(
  handle: DatabaseHandle,
  siteId: string,
): ERouteTemplate[] {
  return handle.db
    .select()
    .from(routeTemplates)
    .where(eq(routeTemplates.siteId, siteId))
    .orderBy(routeTemplates.pattern)
    .all();
}

// ---------------- ACTION MANIFESTS ----------------

export function getNextManifestVersion(
  handle: DatabaseHandle,
  siteId: string,
  actionName: string,
): number {
  const row = handle.sqlite
    .prepare(
      `SELECT COALESCE(MAX(version), 0) AS max_ver
       FROM action_manifests
       WHERE site_id = ? AND action_name = ?`,
    )
    .get(siteId, actionName) as { max_ver: number } | undefined;
  return (row?.max_ver ?? 0) + 1;
}

export function insertActionManifest(
  handle: DatabaseHandle,
  input: ActionManifestInput,
): ActionManifest {
  const validated = parseManifest(input);
  const id = validated.id ?? crypto.randomUUID();
  const serialized = serializeManifestColumns({
    input_schema: validated.input_schema,
    execution_plan: validated.execution_plan,
    verify_rules: validated.verify_rules,
  });

  handle.db
    .insert(actionManifests)
    .values({
      id,
      siteId: validated.site_id,
      actionName: validated.action_name,
      version: validated.version,
      sideEffect: validated.side_effect,
      requiresAuth: validated.requires_auth ? 1 : 0,
      status: validated.status,
      inputSchema: serialized.input_schema,
      executionPlan: serialized.execution_plan,
      verifyRules: serialized.verify_rules,
      driftScore: validated.drift_score,
    })
    .run();

  const created = getManifestById(handle, id);
  if (!created) {
    throw new Error(`Failed to load inserted manifest ${id}`);
  }
  return created;
}

export function getManifestById(
  handle: DatabaseHandle,
  manifestId: string,
): ActionManifest | undefined {
  const row = handle.db
    .select()
    .from(actionManifests)
    .where(eq(actionManifests.id, manifestId))
    .get();
  return row ? deserializeManifestRow(toDbRow(row)) : undefined;
}

export function getManifestWithSiteById(
  handle: DatabaseHandle,
  manifestId: string,
): ManifestWithSite | undefined {
  const row = handle.db
    .select({
      manifest: actionManifests,
      site: sites,
    })
    .from(actionManifests)
    .innerJoin(sites, eq(actionManifests.siteId, sites.id))
    .where(eq(actionManifests.id, manifestId))
    .get();
  if (!row) return undefined;
  return {
    manifest: deserializeManifestRow(toDbRow(row.manifest)),
    site: row.site,
  };
}

export function getLatestPublishedManifest(
  handle: DatabaseHandle,
  domain: string,
  actionName: string,
): ManifestWithSite | undefined {
  const row = handle.db
    .select({
      manifest: actionManifests,
      site: sites,
    })
    .from(actionManifests)
    .innerJoin(sites, eq(actionManifests.siteId, sites.id))
    .where(
      and(
        eq(sites.domain, domain.trim().toLowerCase()),
        eq(actionManifests.actionName, actionName),
        eq(actionManifests.status, "published"),
      ),
    )
    .orderBy(desc(actionManifests.version))
    .limit(1)
    .get();

  if (!row) return undefined;
  return {
    manifest: deserializeManifestRow(toDbRow(row.manifest)),
    site: row.site,
  };
}

export function listPublishedManifestsWithSite(
  handle: DatabaseHandle,
): ManifestWithSite[] {
  const rows = handle.db
    .select({
      manifest: actionManifests,
      site: sites,
    })
    .from(actionManifests)
    .innerJoin(sites, eq(actionManifests.siteId, sites.id))
    .where(eq(actionManifests.status, "published"))
    .orderBy(sites.domain, actionManifests.actionName, desc(actionManifests.version))
    .all();

  const latestByKey = new Map<string, ManifestWithSite>();
  for (const row of rows) {
    const key = `${row.site.domain}.${row.manifest.actionName}`;
    if (!latestByKey.has(key)) {
      latestByKey.set(key, {
        manifest: deserializeManifestRow(toDbRow(row.manifest)),
        site: row.site,
      });
    }
  }
  return Array.from(latestByKey.values());
}

export function listManifests(
  handle: DatabaseHandle,
  filters?: { domain?: string | undefined; status?: ManifestStatus | undefined },
): ManifestWithSite[] {
  const conditions = [];
  if (filters?.domain) {
    conditions.push(eq(sites.domain, filters.domain.trim().toLowerCase()));
  }
  if (filters?.status) {
    conditions.push(eq(actionManifests.status, filters.status));
  }

  const baseQuery = handle.db
    .select({
      manifest: actionManifests,
      site: sites,
    })
    .from(actionManifests)
    .innerJoin(sites, eq(actionManifests.siteId, sites.id));

  const rows =
    conditions.length > 0
      ? baseQuery
          .where(and(...conditions))
          .orderBy(desc(actionManifests.createdAt), desc(actionManifests.version))
          .all()
      : baseQuery
          .orderBy(desc(actionManifests.createdAt), desc(actionManifests.version))
          .all();

  return rows.map((r) => ({
    manifest: deserializeManifestRow(toDbRow(r.manifest)),
    site: r.site,
  }));
}

export function listReadOnlyManifestsWithSite(
  handle: DatabaseHandle,
  includeDrafts = false,
): ManifestWithSite[] {
  const rows = handle.db
    .select({
      manifest: actionManifests,
      site: sites,
    })
    .from(actionManifests)
    .innerJoin(sites, eq(actionManifests.siteId, sites.id))
    .where(
      includeDrafts
        ? eq(actionManifests.sideEffect, "read")
        : and(
            eq(actionManifests.sideEffect, "read"),
            eq(actionManifests.status, "published"),
          ),
    )
    .orderBy(sites.domain, actionManifests.actionName, desc(actionManifests.version))
    .all();

  return rows.map((r) => ({
    manifest: deserializeManifestRow(toDbRow(r.manifest)),
    site: r.site,
  }));
}

export function updateManifestStatus(
  handle: DatabaseHandle,
  manifestId: string,
  status: ManifestStatus,
): ActionManifest {
  const existing = getManifestById(handle, manifestId);
  if (!existing) {
    throw new ManifestNotFoundError(`Manifest ${manifestId} not found`);
  }

  const tx = handle.sqlite.transaction(() => {
    if (status === "published") {
      handle.sqlite
        .prepare(
          `UPDATE action_manifests
           SET status = 'deprecated'
           WHERE site_id = ? AND action_name = ? AND status = 'published' AND id != ?`,
        )
        .run(existing.site_id, existing.action_name, manifestId);
    }
    handle.sqlite
      .prepare(`UPDATE action_manifests SET status = ? WHERE id = ?`)
      .run(status, manifestId);
  });
  tx();

  const updated = getManifestById(handle, manifestId);
  if (!updated) {
    throw new ManifestNotFoundError(`Manifest ${manifestId} missing after update`);
  }
  return updated;
}

export function updateManifestDriftScore(
  handle: DatabaseHandle,
  manifestId: string,
  driftScore: number,
): void {
  const clamped = Math.max(0, Math.min(100, Number(driftScore.toFixed(2))));
  handle.db
    .update(actionManifests)
    .set({ driftScore: clamped })
    .where(eq(actionManifests.id, manifestId))
    .run();
}

// ---------------- IDEMPOTENCY KEYS ----------------

export type IdempotencyAcquireResult =
  | { state: "acquired" }
  | { state: "completed"; responseJson: string };

export function acquireIdempotencyLock(
  handle: DatabaseHandle,
  params: {
    key: string;
    manifestId: string;
    requestHash: string;
    ttlSeconds: number;
  },
): IdempotencyAcquireResult {
  const expiresAt = new Date(
    Date.now() + params.ttlSeconds * 1000,
  ).toISOString();

  const tx = handle.sqlite.transaction((): IdempotencyAcquireResult => {
    handle.sqlite
      .prepare(
        `DELETE FROM idempotency_keys WHERE key = ? AND expires_at <= ?`,
      )
      .run(params.key, new Date().toISOString());

    const existing = handle.sqlite
      .prepare(
        `SELECT key, manifest_id, request_hash, status, response_json, expires_at
         FROM idempotency_keys
         WHERE key = ?`,
      )
      .get(params.key) as
      | {
          key: string;
          manifest_id: string;
          request_hash: string;
          status: "in_progress" | "completed" | "failed";
          response_json: string | null;
          expires_at: string;
        }
      | undefined;

    if (existing) {
      if (
        existing.manifest_id !== params.manifestId ||
        existing.request_hash !== params.requestHash
      ) {
        throw new IdempotencyConflictError(
          `Idempotency key "${params.key}" was already used with a different manifest or payload`,
        );
      }

      if (existing.status === "completed") {
        return {
          state: "completed",
          responseJson: existing.response_json ?? "{}",
        };
      }

      if (existing.status === "in_progress") {
        throw new IdempotencyInProgressError(
          `Action with idempotency key "${params.key}" is currently in progress; retry shortly`,
        );
      }

      // Previous attempt failed -> allow retry
      handle.sqlite
        .prepare(
          `UPDATE idempotency_keys
           SET status = 'in_progress', response_json = NULL, expires_at = ?
           WHERE key = ?`,
        )
        .run(expiresAt, params.key);
      return { state: "acquired" };
    }

    handle.sqlite
      .prepare(
        `INSERT INTO idempotency_keys (key, manifest_id, request_hash, status, response_json, expires_at)
         VALUES (?, ?, ?, 'in_progress', NULL, ?)`,
      )
      .run(params.key, params.manifestId, params.requestHash, expiresAt);

    return { state: "acquired" };
  });

  return tx.immediate();
}

export function completeIdempotencyKey(
  handle: DatabaseHandle,
  key: string,
  responseJson: string,
): void {
  handle.db
    .update(idempotencyKeys)
    .set({
      status: "completed",
      responseJson,
    })
    .where(eq(idempotencyKeys.key, key))
    .run();
}

export function failIdempotencyKey(
  handle: DatabaseHandle,
  key: string,
  errorJson?: string,
): void {
  handle.db
    .update(idempotencyKeys)
    .set({
      status: "failed",
      responseJson: errorJson ?? null,
    })
    .where(eq(idempotencyKeys.key, key))
    .run();
}

export function getIdempotencyKey(
  handle: DatabaseHandle,
  key: string,
): EIdempotencyKey | undefined {
  return handle.db
    .select()
    .from(idempotencyKeys)
    .where(eq(idempotencyKeys.key, key))
    .get();
}

// ---------------- EXECUTION RECEIPTS ----------------

export function insertExecutionReceipt(
  handle: DatabaseHandle,
  input: {
    id?: string;
    manifestId: string;
    manifestVer: number;
    idempotencyKey?: string | null;
    actorId: string;
    inputHash: string;
    executionMode: ExecutionMode;
    verified: boolean;
    verifyDetails: unknown;
    durationMs: number;
    errorMessage?: string | null;
  },
): EExecutionReceipt {
  const id = input.id ?? crypto.randomUUID();
  handle.db
    .insert(executionReceipts)
    .values({
      id,
      manifestId: input.manifestId,
      manifestVer: input.manifestVer,
      idempotencyKey: input.idempotencyKey ?? null,
      actorId: input.actorId,
      inputHash: input.inputHash,
      executionMode: input.executionMode,
      verified: input.verified ? 1 : 0,
      verifyDetails: JSON.stringify(input.verifyDetails),
      durationMs: Math.max(0, Math.round(input.durationMs)),
      errorMessage: input.errorMessage ?? null,
    })
    .run();

  const created = getReceiptById(handle, id);
  if (!created) throw new Error(`Failed to load inserted receipt ${id}`);
  return created;
}

export function getReceiptById(
  handle: DatabaseHandle,
  id: string,
): EExecutionReceipt | undefined {
  return handle.db
    .select()
    .from(executionReceipts)
    .where(eq(executionReceipts.id, id))
    .get();
}

export function listReceipts(
  handle: DatabaseHandle,
  options?: { manifestId?: string | undefined; limit?: number | undefined },
): EExecutionReceipt[] {
  const limit = options?.limit ?? 50;
  if (options?.manifestId) {
    return handle.db
      .select()
      .from(executionReceipts)
      .where(eq(executionReceipts.manifestId, options.manifestId))
      .orderBy(desc(executionReceipts.createdAt))
      .limit(limit)
      .all();
  }
  return handle.db
    .select()
    .from(executionReceipts)
    .orderBy(desc(executionReceipts.createdAt))
    .limit(limit)
    .all();
}

// ---------------- DRIFT CHECKS ----------------

export function insertDriftCheck(
  handle: DatabaseHandle,
  input: {
    id?: string;
    manifestId: string;
    passed: boolean;
    failureReason?: string | null;
    snapshotDiff?: unknown;
  },
): EDriftCheck {
  const id = input.id ?? crypto.randomUUID();
  handle.db
    .insert(driftChecks)
    .values({
      id,
      manifestId: input.manifestId,
      passed: input.passed ? 1 : 0,
      failureReason: input.failureReason ?? null,
      snapshotDiff:
        input.snapshotDiff !== undefined
          ? JSON.stringify(input.snapshotDiff)
          : null,
    })
    .run();

  const created = handle.db
    .select()
    .from(driftChecks)
    .where(eq(driftChecks.id, id))
    .get();
  if (!created) throw new Error(`Failed to load drift check ${id}`);
  return created;
}

export function listRecentDriftChecks(
  handle: DatabaseHandle,
  options?: { manifestId?: string | undefined; limit?: number | undefined },
): EDriftCheck[] {
  const limit = options?.limit ?? 20;
  if (options?.manifestId) {
    return handle.db
      .select()
      .from(driftChecks)
      .where(eq(driftChecks.manifestId, options.manifestId))
      .orderBy(desc(driftChecks.checkedAt))
      .limit(limit)
      .all();
  }
  return handle.db
    .select()
    .from(driftChecks)
    .orderBy(desc(driftChecks.checkedAt))
    .limit(limit)
    .all();
}

export function computeRollingDriftScore(
  handle: DatabaseHandle,
  manifestId: string,
  windowSize = 10,
): number {
  const recent = handle.sqlite
    .prepare(
      `SELECT passed
       FROM drift_checks
       WHERE manifest_id = ?
       ORDER BY checked_at DESC, rowid DESC
       LIMIT ?`,
    )
    .all(manifestId, windowSize) as Array<{ passed: number }>;

  if (recent.length === 0) return 0;
  const failures = recent.filter((r) => r.passed === 0).length;
  return Number(((failures / recent.length) * 100).toFixed(2));
}

// ---------------- DASHBOARD STATS ----------------

export interface DashboardStats {
  totalSites: number;
  totalRoutes: number;
  totalManifests: number;
  publishedManifests: number;
  draftManifests: number;
  totalReceipts: number;
  verifiedReceipts: number;
  failedReceipts: number;
  totalDriftChecks: number;
  failedDriftChecks: number;
}

export function getDashboardStats(handle: DatabaseHandle): DashboardStats {
  const totalSites =
    handle.db.select({ n: count() }).from(sites).get()?.n ?? 0;
  const totalRoutes =
    handle.db.select({ n: count() }).from(routeTemplates).get()?.n ?? 0;
  const totalManifests =
    handle.db.select({ n: count() }).from(actionManifests).get()?.n ?? 0;
  const publishedManifests =
    handle.db
      .select({ n: count() })
      .from(actionManifests)
      .where(eq(actionManifests.status, "published"))
      .get()?.n ?? 0;
  const draftManifests =
    handle.db
      .select({ n: count() })
      .from(actionManifests)
      .where(eq(actionManifests.status, "draft"))
      .get()?.n ?? 0;
  const totalReceipts =
    handle.db.select({ n: count() }).from(executionReceipts).get()?.n ?? 0;
  const verifiedReceipts =
    handle.db
      .select({ n: count() })
      .from(executionReceipts)
      .where(eq(executionReceipts.verified, 1))
      .get()?.n ?? 0;
  const totalDriftChecks =
    handle.db.select({ n: count() }).from(driftChecks).get()?.n ?? 0;
  const failedDriftChecks =
    handle.db
      .select({ n: count() })
      .from(driftChecks)
      .where(eq(driftChecks.passed, 0))
      .get()?.n ?? 0;

  return {
    totalSites,
    totalRoutes,
    totalManifests,
    publishedManifests,
    draftManifests,
    totalReceipts,
    verifiedReceipts,
    failedReceipts: totalReceipts - verifiedReceipts,
    totalDriftChecks,
    failedDriftChecks,
  };
}
