import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { seedDatabase } from "./seed.js";
import { openDatabase, type DatabaseHandle } from "./client.js";
import {
  acquireIdempotencyLock,
  completeIdempotencyKey,
  getDashboardStats,
  listPublishedManifestsWithSite,
  listSites,
} from "./queries.js";

describe("SQLite client, WAL pragmas, schema & seed", () => {
  const handles: DatabaseHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const h of handles.splice(0)) h.close();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates parent directory, enables WAL mode, foreign_keys, and busy_timeout", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yaweb-db-"));
    tempDirs.push(dir);
    const dbFile = path.join(dir, "nested", "openagentweb.db");

    const handle = openDatabase(dbFile);
    handles.push(handle);

    expect(fs.existsSync(dbFile)).toBe(true);
    const journalMode = handle.sqlite.pragma("journal_mode", { simple: true });
    const foreignKeys = handle.sqlite.pragma("foreign_keys", { simple: true });
    const busyTimeout = handle.sqlite.pragma("busy_timeout", { simple: true });

    expect(String(journalMode).toLowerCase()).toBe("wal");
    expect(foreignKeys).toBe(1);
    expect(busyTimeout).toBe(5000);

    const tables = handle.sqlite
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
      )
      .all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name)).toEqual([
      "action_manifests",
      "drift_checks",
      "execution_receipts",
      "idempotency_keys",
      "route_templates",
      "sites",
    ]);
  });

  it("seeds sample site and published actions idempotently", () => {
    const handle = openDatabase(":memory:");
    handles.push(handle);

    const first = seedDatabase(handle, "http://127.0.0.1:9999");
    const second = seedDatabase(handle, "http://127.0.0.1:9999");

    expect(first.manifestIds).toEqual(second.manifestIds);
    expect(listSites(handle)).toHaveLength(1);
    const published = listPublishedManifestsWithSite(handle);
    expect(published.map((m) => m.manifest.action_name).sort()).toEqual([
      "charge_payment",
      "create_booking",
      "get_item",
    ]);

    const stats = getDashboardStats(handle);
    expect(stats.totalSites).toBe(1);
    expect(stats.publishedManifests).toBe(3);
    expect(stats.totalRoutes).toBe(3);
  });

  it("enforces transactional idempotency lock states", () => {
    const handle = openDatabase(":memory:");
    handles.push(handle);

    const seeded = seedDatabase(handle, "http://127.0.0.1:9999");
    const manifestId = seeded.manifestIds[1]!;

    const lock1 = acquireIdempotencyLock(handle, {
      key: "idem-key-1",
      manifestId,
      requestHash: "hash-abc",
      ttlSeconds: 600,
    });
    expect(lock1.state).toBe("acquired");

    // In-progress conflict
    expect(() =>
      acquireIdempotencyLock(handle, {
        key: "idem-key-1",
        manifestId,
        requestHash: "hash-abc",
        ttlSeconds: 600,
      }),
    ).toThrow(/in progress/i);

    completeIdempotencyKey(handle, "idem-key-1", JSON.stringify({ ok: true }));

    // Completed returns cached response
    const replay = acquireIdempotencyLock(handle, {
      key: "idem-key-1",
      manifestId,
      requestHash: "hash-abc",
      ttlSeconds: 600,
    });
    expect(replay).toEqual({
      state: "completed",
      responseJson: JSON.stringify({ ok: true }),
    });

    // Different payload with same key throws conflict
    expect(() =>
      acquireIdempotencyLock(handle, {
        key: "idem-key-1",
        manifestId,
        requestHash: "hash-different",
        ttlSeconds: 600,
      }),
    ).toThrow(/different manifest or payload/i);
  });
});
