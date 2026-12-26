import crypto from "node:crypto";
import type { Context } from "hono";
import type { DatabaseHandle } from "../../db/client.js";
import {
  getManifestById,
  getNextManifestVersion,
  getReceiptById,
  getSiteByDomain,
  insertActionManifest,
  listManifests,
  listReceipts,
  listRecentDriftChecks,
  listRouteTemplatesBySite,
  listSites,
  updateManifestStatus,
  upsertSite,
} from "../../db/queries.js";
import {
  AuthTypeSchema,
  ManifestStatusSchema,
  SiteStatusSchema,
  validateManifest,
  type ManifestStatus,
} from "../../lib/manifest-schema.js";
import { runCanaryChecks } from "../../service/canary/canary.js";
import { ActionRunner } from "../../service/runner/action-runner.js";
import { YawebError, handleError } from "../../utils/error.js";
import { Logger } from "../../utils/logger.js";

const logger = new Logger("API");

function errorResponse(c: Context, err: unknown) {
  handleError(err, logger, `${c.req.method} ${c.req.path}`);
  if (err instanceof YawebError) {
    return c.json(
      {
        error: err.name,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      },
      err.statusCode as 400 | 401 | 403 | 404 | 409 | 422 | 500 | 502,
    );
  }
  return c.json(
    {
      error: "Internal Server Error",
      message: err instanceof Error ? err.message : String(err),
    },
    500,
  );
}

export function createActionsController(
  handle: DatabaseHandle,
  runner?: ActionRunner,
) {
  const actionRunner = runner ?? new ActionRunner(handle);

  return {
    listSitesHandler(c: Context) {
      const allSites = listSites(handle).map((site) => ({
        ...site,
        routeCount: listRouteTemplatesBySite(handle, site.id).length,
      }));
      return c.json({ sites: allSites });
    },

    async upsertSiteHandler(c: Context) {
      try {
        const body = (await c.req.json()) as Record<string, unknown>;
        if (typeof body.domain !== "string" || !body.domain.trim()) {
          return c.json({ error: "domain is required" }, 400);
        }
        const displayName =
          typeof body.displayName === "string" && body.displayName.trim()
            ? body.displayName.trim()
            : body.domain.trim();
        const authType = body.authType
          ? AuthTypeSchema.parse(body.authType)
          : undefined;
        const status = body.status
          ? SiteStatusSchema.parse(body.status)
          : undefined;

        const site = upsertSite(handle, {
          domain: body.domain,
          displayName,
          ...(authType ? { authType } : {}),
          ...(status ? { status } : {}),
        });
        return c.json({ site }, 201);
      } catch (err) {
        return errorResponse(c, err);
      }
    },

    listManifestsHandler(c: Context) {
      const domain = c.req.query("domain");
      const rawStatus = c.req.query("status");
      let status: ManifestStatus | undefined;
      if (rawStatus) {
        const parsed = ManifestStatusSchema.safeParse(rawStatus);
        if (!parsed.success) {
          return c.json({ error: `Invalid status "${rawStatus}"` }, 400);
        }
        status = parsed.data;
      }

      const items = listManifests(handle, { domain, status }).map(
        ({ site, manifest }) => ({
          tool: `${site.domain}.${manifest.action_name}`,
          domain: site.domain,
          siteDisplayName: site.displayName,
          manifest,
        }),
      );
      return c.json({ manifests: items });
    },

    getManifestHandler(c: Context) {
      const id = c.req.param("id") ?? "";
      const manifest = getManifestById(handle, id);
      if (!manifest) {
        return c.json({ error: `Manifest ${id} not found` }, 404);
      }
      return c.json({ manifest });
    },

    async createManifestHandler(c: Context) {
      try {
        const body = (await c.req.json()) as Record<string, unknown>;
        let siteId = typeof body.site_id === "string" ? body.site_id : undefined;

        if (!siteId && typeof body.domain === "string") {
          const site =
            getSiteByDomain(handle, body.domain) ??
            upsertSite(handle, {
              domain: body.domain,
              displayName: body.domain,
            });
          siteId = site.id;
        }

        if (!siteId) {
          return c.json({ error: "site_id or domain is required" }, 400);
        }

        const actionName =
          typeof body.action_name === "string" ? body.action_name : "";
        const version =
          typeof body.version === "number"
            ? body.version
            : getNextManifestVersion(handle, siteId, actionName);

        const candidate = {
          ...body,
          id: typeof body.id === "string" ? body.id : crypto.randomUUID(),
          site_id: siteId,
          version,
        };

        const validated = validateManifest(candidate);
        if (!validated.success) {
          return c.json(
            { error: "Manifest validation failed", details: validated.errors },
            400,
          );
        }

        const created = insertActionManifest(handle, validated.data);
        return c.json({ manifest: created }, 201);
      } catch (err) {
        return errorResponse(c, err);
      }
    },

    publishManifestHandler(c: Context) {
      try {
        const id = c.req.param("id") ?? "";
        const updated = updateManifestStatus(handle, id, "published");
        return c.json({ manifest: updated });
      } catch (err) {
        return errorResponse(c, err);
      }
    },

    async updateManifestStatusHandler(c: Context) {
      try {
        const id = c.req.param("id") ?? "";
        const body = (await c.req.json()) as { status?: unknown };
        const parsed = ManifestStatusSchema.safeParse(body.status);
        if (!parsed.success) {
          return c.json({ error: "Valid status is required" }, 400);
        }
        const updated = updateManifestStatus(handle, id, parsed.data);
        return c.json({ manifest: updated });
      } catch (err) {
        return errorResponse(c, err);
      }
    },

    async executeActionHandler(c: Context) {
      try {
        const domain = c.req.param("domain");
        const actionName = c.req.param("actionName");

        const body = (await c.req.json().catch(() => ({}))) as Record<
          string,
          unknown
        >;
        const input =
          body.input && typeof body.input === "object" && !Array.isArray(body.input)
            ? (body.input as Record<string, unknown>)
            : body;

        const idempotencyKey =
          c.req.header("idempotency-key") ??
          (typeof body.idempotencyKey === "string"
            ? body.idempotencyKey
            : undefined);

        const approvalToken =
          c.req.header("x-approval-token") ??
          (typeof body.approvalToken === "string"
            ? body.approvalToken
            : undefined);

        const actorId =
          c.req.header("x-actor-id") ??
          (typeof body.actorId === "string" ? body.actorId : "rest-client");

        const result = await actionRunner.execute({
          domain,
          actionName,
          input,
          actorId,
          idempotencyKey,
          approvalToken,
        });

        return c.json(result, result.verified ? 200 : 422);
      } catch (err) {
        return errorResponse(c, err);
      }
    },

    listReceiptsHandler(c: Context) {
      const manifestId = c.req.query("manifestId");
      const rawLimit = c.req.query("limit");
      const limit = rawLimit ? Math.min(200, Math.max(1, Number(rawLimit))) : 50;
      const rows = listReceipts(handle, { manifestId, limit });
      return c.json({ receipts: rows });
    },

    getReceiptHandler(c: Context) {
      const id = c.req.param("id") ?? "";
      const row = getReceiptById(handle, id);
      if (!row) {
        return c.json({ error: `Receipt ${id} not found` }, 404);
      }
      return c.json({ receipt: row });
    },

    listDriftHandler(c: Context) {
      const manifestId = c.req.query("manifestId");
      const checks = listRecentDriftChecks(handle, { manifestId, limit: 50 });
      const manifests = listManifests(handle).map(({ site, manifest }) => ({
        id: manifest.id,
        tool: `${site.domain}.${manifest.action_name}`,
        version: manifest.version,
        status: manifest.status,
        sideEffect: manifest.side_effect,
        driftScore: manifest.drift_score,
      }));
      return c.json({ manifests, checks });
    },

    async runCanaryHandler(c: Context) {
      try {
        const body = (await c.req.json().catch(() => ({}))) as {
          includeDrafts?: boolean;
          useTempCopy?: boolean;
        };
        const summary = await runCanaryChecks({
          dbHandle: handle,
          includeDrafts: Boolean(body.includeDrafts),
          useTempCopy: body.useTempCopy ?? true,
        });
        return c.json(summary);
      } catch (err) {
        return errorResponse(c, err);
      }
    },
  };
}
