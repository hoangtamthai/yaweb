import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { openDatabase, type DatabaseHandle } from "../../db/client.js";
import {
  getManifestById,
  getSiteById,
  insertActionManifest,
  listReceipts,
  listRecentDriftChecks,
  upsertSite,
} from "../../db/queries.js";
import { runCanaryChecks } from "./canary.js";

describe("Canary drift detection & rolling drift_score", () => {
  let server: http.Server;
  let baseUrl: string;
  let breakDomSelector = false;
  const handles: DatabaseHandle[] = [];
  const tempDirs: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/catalog") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        if (breakDomSelector) {
          res.end(`<!doctype html>
            <html>
              <head><title>Redesigned Catalog</title></head>
              <body>
                <main><div class="new-grid-v2">Completely changed markup</div></main>
              </body>
            </html>`);
        } else {
          res.end(`<!doctype html>
            <html>
              <head><title>Catalog</title></head>
              <body>
                <h1>Products</h1>
                <div class="catalog-ready">In Stock Items</div>
              </body>
            </html>`);
        }
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Bind error");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(() => {
    breakDomSelector = false;
    for (const h of handles.splice(0)) h.close();
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("runs read-only Playwright manifests against a temp DB copy, raises drift_score on broken selector, and marks site degraded", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yaweb-canary-test-"));
    tempDirs.push(dir);
    const dbFile = path.join(dir, "openagentweb.db");
    const handle = openDatabase(dbFile);
    handles.push(handle);

    const site = upsertSite(handle, {
      domain: "shop.canary.test",
      displayName: "Shop Canary",
    });

    const manifest = insertActionManifest(handle, {
      id: crypto.randomUUID(),
      site_id: site.id,
      action_name: "browse_catalog",
      version: 1,
      side_effect: "read",
      status: "published",
      input_schema: {
        type: "object",
        properties: {},
      },
      execution_plan: {
        kind: "playwright",
        url: `${baseUrl}/catalog`,
        steps: [
          {
            action: "extract_text",
            locator: { strategy: "css", selector: ".catalog-ready" },
            as: "banner",
            timeoutMs: 1200,
          },
        ],
        timeoutMs: 2500,
      },
      verify_rules: [
        {
          kind: "dom_selector_visible",
          selector: ".catalog-ready",
          timeoutMs: 1200,
          textContains: "In Stock",
        },
      ],
    });

    // 1. Healthy canary run against temp copy
    const run1 = await runCanaryChecks({
      dbHandle: handle,
      useTempCopy: true,
      windowSize: 10,
      degradedThreshold: 50,
    });

    expect(run1.usedTempCopy).toBe(true);
    expect(run1.totalChecked).toBe(1);
    expect(run1.passed).toBe(1);
    expect(run1.reports[0]?.driftScore).toBe(0);

    // Primary execution_receipts was NOT polluted because execution ran on temp copy!
    expect(listReceipts(handle)).toHaveLength(0);
    expect(getManifestById(handle, manifest.id)?.drift_score).toBe(0);
    expect(getSiteById(handle, site.id)?.status).toBe("active");

    // 2. Deliberately break the DOM selector on target site
    breakDomSelector = true;

    const run2 = await runCanaryChecks({
      dbHandle: handle,
      useTempCopy: true,
      windowSize: 10,
      degradedThreshold: 50,
    });

    expect(run2.failed).toBe(1);
    expect(run2.reports[0]?.passed).toBe(false);
    expect(run2.reports[0]?.driftScore).toBe(50);

    const checks = listRecentDriftChecks(handle, { manifestId: manifest.id });
    expect(checks).toHaveLength(2);
    expect(checks.some((c) => c.passed === 0)).toBe(true);
    expect(getManifestById(handle, manifest.id)?.drift_score).toBe(50);
    expect(getSiteById(handle, site.id)?.status).toBe("degraded");
  });
});
