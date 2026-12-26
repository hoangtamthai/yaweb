import http from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { seedDatabase } from "../db/seed.js";
import { createApp } from "../app.js";
import { openDatabase, type DatabaseHandle } from "../db/client.js";
import { ENV } from "../utils/env.js";
import { createDemoRouter } from "./router/demo.js";

describe("Hono REST API, Landing UI & Dashboard", () => {
  let targetServer: http.Server;
  let targetBaseUrl: string;
  const handles: DatabaseHandle[] = [];

  beforeAll(async () => {
    const demoRouter = createDemoRouter();
    targetServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = Buffer.concat(chunks);
      const pathname = url.pathname.replace(/^\/demo/, "") || "/";
      const honoRes = await demoRouter.fetch(
        new Request(`http://127.0.0.1${pathname}`, {
          method: req.method ?? "GET",
          headers: { "Content-Type": "application/json" },
          ...(body.length > 0 && req.method !== "GET" ? { body } : {}),
        }),
      );
      const respHeaders: Record<string, string> = {};
      honoRes.headers.forEach((value, key) => {
        respHeaders[key] = value;
      });
      res.writeHead(honoRes.status, respHeaders);
      res.end(Buffer.from(await honoRes.arrayBuffer()));
    });

    await new Promise<void>((resolve) => {
      targetServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = targetServer.address();
    if (!addr || typeof addr === "string") throw new Error("Bind error");
    targetBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
  });

  afterEach(() => {
    for (const h of handles.splice(0)) h.close();
  });

  it("serves health, REST manifest lifecycle, idempotent action execution, landing UI, and protected dashboard", async () => {
    const handle = openDatabase(":memory:");
    handles.push(handle);
    seedDatabase(handle, targetBaseUrl);

    const app = createApp(handle, { approvalToken: "rest-approve-token" });

    // Health
    const healthRes = await app.request("/health");
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      status: string;
      sqlite: { publishedManifests: number };
    };
    expect(health.status).toBe("ok");
    expect(health.sqlite.publishedManifests).toBe(3);

    // Landing page (yastream style)
    const landingRes = await app.request("/");
    expect(landingRes.status).toBe(200);
    const landingHtml = await landingRes.text();
    expect(landingHtml).toContain("Yet Another Web");
    expect(landingHtml).toContain("/css/style.css");

    // Dashboard requires DEBUG_KEY
    const dashDenied = await app.request("/dashboard");
    expect(dashDenied.status).toBe(403);
    const dashOk = await app.request(
      `/dashboard?key=${encodeURIComponent(ENV.DEBUG_KEY)}`,
    );
    expect(dashOk.status).toBe(200);
    const dashHtml = await dashOk.text();
    expect(dashHtml).toContain("yaweb dashboard");
    expect(dashHtml).toContain("demo.yaweb.local.get_item");

    // Execute write action via REST with Idempotency-Key
    const exec1 = await app.request(
      "/api/actions/demo.yaweb.local/create_booking/execute",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "rest-key-1",
          "X-Actor-Id": "rest-agent",
        },
        body: JSON.stringify({
          guest_name: "Katherine Johnson",
          date: "2026-12-26",
          guests: 3,
        }),
      },
    );
    expect(exec1.status).toBe(200);
    const body1 = (await exec1.json()) as {
      verified: boolean;
      replayed: boolean;
      receiptId: string;
    };
    expect(body1.verified).toBe(true);
    expect(body1.replayed).toBe(false);

    // Replay returns same receiptId with replayed: true
    const exec2 = await app.request(
      "/api/actions/demo.yaweb.local/create_booking/execute",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "rest-key-1",
        },
        body: JSON.stringify({
          guest_name: "Katherine Johnson",
          date: "2026-12-26",
          guests: 3,
        }),
      },
    );
    expect(exec2.status).toBe(200);
    const body2 = (await exec2.json()) as {
      replayed: boolean;
      receiptId: string;
    };
    expect(body2.replayed).toBe(true);
    expect(body2.receiptId).toBe(body1.receiptId);

    // Create draft manifest via REST and publish it
    const createRes = await app.request("/api/manifests", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        domain: "demo.yaweb.local",
        action_name: "check_item_status",
        side_effect: "read",
        input_schema: {
          type: "object",
          properties: { id: { type: "string", default: "42" } },
        },
        execution_plan: {
          kind: "http",
          method: "GET",
          url: `${targetBaseUrl}/demo/items/{{id}}`,
        },
        verify_rules: [{ kind: "http_status", expected: 200 }],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { manifest: { id: string; status: string } };
    expect(created.manifest.status).toBe("draft");

    const pubRes = await app.request(
      `/api/manifests/${created.manifest.id}/publish`,
      { method: "POST" },
    );
    expect(pubRes.status).toBe(200);
    const published = (await pubRes.json()) as { manifest: { status: string } };
    expect(published.manifest.status).toBe("published");

    // Receipts endpoint returns recorded receipt
    const receiptsRes = await app.request("/api/receipts");
    expect(receiptsRes.status).toBe(200);
    const receiptsPayload = (await receiptsRes.json()) as { receipts: unknown[] };
    expect(receiptsPayload.receipts).toHaveLength(1);
  });
});
