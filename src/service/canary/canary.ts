import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Browser } from "playwright";
import { openDatabase, type DatabaseHandle } from "../../db/client.js";
import {
  computeRollingDriftScore,
  insertDriftCheck,
  listReadOnlyManifestsWithSite,
  updateManifestDriftScore,
  updateSiteStatus,
} from "../../db/queries.js";
import { extractDefaultInput } from "../../lib/manifest-schema.js";
import { launchChromium } from "../../utils/browser.js";
import { ENV } from "../../utils/env.js";
import { Logger } from "../../utils/logger.js";
import { ActionRunner } from "../runner/action-runner.js";

const logger = new Logger("CANARY");

export interface CanaryRunOptions {
  dbHandle?: DatabaseHandle | undefined;
  databasePath?: string | undefined;
  includeDrafts?: boolean | undefined;
  windowSize?: number | undefined;
  degradedThreshold?: number | undefined;
  useTempCopy?: boolean | undefined;
  manifestIds?: string[] | undefined;
}

export interface CanaryCheckReport {
  manifestId: string;
  domain: string;
  actionName: string;
  version: number;
  passed: boolean;
  driftScore: number;
  durationMs: number;
  failureReason: string | null;
  driftCheckId: string;
}

export interface CanarySummary {
  checkedAt: string;
  usedTempCopy: boolean;
  totalChecked: number;
  passed: number;
  failed: number;
  reports: CanaryCheckReport[];
}

export async function runCanaryChecks(
  options: CanaryRunOptions = {},
): Promise<CanarySummary> {
  const ownedTarget = !options.dbHandle;
  const targetHandle = options.dbHandle ?? openDatabase(options.databasePath);
  const windowSize = options.windowSize ?? ENV.CANARY_WINDOW_SIZE;
  const degradedThreshold =
    options.degradedThreshold ?? ENV.DRIFT_DEGRADED_THRESHOLD;

  const canCopyFile =
    options.useTempCopy !== false &&
    targetHandle.path !== ":memory:" &&
    fs.existsSync(targetHandle.path);

  let tempDir: string | null = null;
  let execHandle: DatabaseHandle = targetHandle;
  let sharedBrowser: Browser | undefined;

  try {
    if (canCopyFile) {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "yaweb-canary-"));
      const tempDbPath = path.join(tempDir, "canary-snapshot.db");
      // Checkpoint WAL before copying snapshot so temp copy has latest committed rows
      targetHandle.sqlite.pragma("wal_checkpoint(PASSIVE)");
      fs.copyFileSync(targetHandle.path, tempDbPath);
      execHandle = openDatabase(tempDbPath);
      logger.debug(`Running canary checks against temp DB copy: ${tempDbPath}`);
    }

    let targets = listReadOnlyManifestsWithSite(
      targetHandle,
      Boolean(options.includeDrafts),
    );
    if (options.manifestIds && options.manifestIds.length > 0) {
      const wanted = new Set(options.manifestIds);
      targets = targets.filter((t) => wanted.has(t.manifest.id));
    }

    const needsBrowser = targets.some(
      (t) =>
        t.manifest.execution_plan.kind === "playwright" ||
        (t.manifest.execution_plan.kind === "http" &&
          Boolean(t.manifest.execution_plan.fallback)),
    );
    if (needsBrowser) {
      sharedBrowser = await launchChromium({ headless: true });
    }

    const runner = new ActionRunner(execHandle, {
      browser: sharedBrowser,
    });

    const reports: CanaryCheckReport[] = [];
    const siteDriftScores = new Map<string, number[]>();

    for (const { manifest, site } of targets) {
      const defaultInput = extractDefaultInput(manifest.input_schema);
      let passed = false;
      let failureReason: string | null = null;
      let durationMs = 0;
      let snapshotDiff: Record<string, unknown> = {};

      try {
        const res = await runner.execute({
          manifestId: manifest.id,
          input: defaultInput,
          actorId: "canary-worker",
          allowUnpublished: Boolean(options.includeDrafts),
        });
        durationMs = res.durationMs;
        passed = res.verified && !res.errorMessage;
        failureReason = passed
          ? null
          : res.errorMessage ?? "Verification rules failed";
        snapshotDiff = {
          executionMode: res.executionMode,
          httpStatus: res.verifyDetails.httpStatus ?? null,
          finalUrl: res.verifyDetails.finalUrl ?? null,
          snapshot: res.verifyDetails.snapshot ?? null,
          failedRules: res.verifyDetails.rules
            .filter((r) => !r.passed)
            .map((r) => ({
              kind: r.rule.kind,
              expected: r.expected,
              actual: r.actual,
              reason: r.reason ?? null,
            })),
        };
      } catch (err) {
        passed = false;
        failureReason = err instanceof Error ? err.message : String(err);
        snapshotDiff = {
          error: failureReason,
        };
      }

      const checkRow = insertDriftCheck(targetHandle, {
        manifestId: manifest.id,
        passed,
        failureReason,
        snapshotDiff,
      });

      const driftScore = computeRollingDriftScore(
        targetHandle,
        manifest.id,
        windowSize,
      );
      updateManifestDriftScore(targetHandle, manifest.id, driftScore);

      const siteScores = siteDriftScores.get(site.id) ?? [];
      siteScores.push(driftScore);
      siteDriftScores.set(site.id, siteScores);

      logger.log(
        `Canary ${site.domain}.${manifest.action_name} v${manifest.version}: ${passed ? "PASS" : "FAIL"} | drift_score=${driftScore}%${failureReason ? ` | ${failureReason}` : ""}`,
      );

      reports.push({
        manifestId: manifest.id,
        domain: site.domain,
        actionName: manifest.action_name,
        version: manifest.version,
        passed,
        driftScore,
        durationMs,
        failureReason,
        driftCheckId: checkRow.id,
      });
    }

    // Update site status based on drift scores
    for (const [siteId, scores] of siteDriftScores.entries()) {
      const maxDrift = Math.max(...scores);
      updateSiteStatus(
        targetHandle,
        siteId,
        maxDrift >= degradedThreshold ? "degraded" : "active",
      );
    }

    const passedCount = reports.filter((r) => r.passed).length;

    return {
      checkedAt: new Date().toISOString(),
      usedTempCopy: canCopyFile,
      totalChecked: reports.length,
      passed: passedCount,
      failed: reports.length - passedCount,
      reports,
    };
  } finally {
    if (sharedBrowser) {
      await sharedBrowser.close().catch(() => {});
    }
    if (execHandle !== targetHandle) {
      execHandle.close();
    }
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    if (ownedTarget) {
      targetHandle.close();
    }
  }
}
