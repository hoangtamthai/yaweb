import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { openDatabase, type DatabaseHandle } from "../../db/client.js";
import { listManifests, listRouteTemplatesBySite } from "../../db/queries.js";
import { compileTrace } from "./compiler.js";
import { recordSession } from "./recorder.js";
import { clusterUrlsToRouteTemplates, parameterizePath } from "./route-clusterer.js";

describe("Indexer: route clustering, Playwright recorder & trace compiler", () => {
  let server: http.Server;
  let baseUrl: string;
  const handles: DatabaseHandle[] = [];
  const tempDirs: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (req.method === "GET" && url.pathname === "/items/42/checkout") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html>
            <head><title>Checkout Item 42</title></head>
            <body>
              <h1>Checkout</h1>
              <form id="booking-form" action="/api/bookings" method="POST">
                <label for="guest_name">Guest Name</label>
                <input id="guest_name" name="guest_name" type="text" required />
                <label for="guests">Guests</label>
                <input id="guests" name="guests" type="number" value="2" required />
                <button type="submit" data-testid="submit-booking">Reserve</button>
              </form>
              <div id="status"></div>
              <script>
                document.getElementById('booking-form').addEventListener('submit', async (e) => {
                  e.preventDefault();
                  const resp = await fetch('/api/bookings', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      guest_name: document.getElementById('guest_name').value,
                      guests: Number(document.getElementById('guests').value)
                    })
                  });
                  const data = await resp.json();
                  document.getElementById('status').textContent = data.status;
                });
              </script>
            </body>
          </html>`);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/bookings") {
        let raw = "";
        req.on("data", (chunk) => {
          raw += chunk;
        });
        req.on("end", () => {
          const parsed = raw ? JSON.parse(raw) : {};
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              status: "confirmed",
              booking_id: "bk-999",
              echo: parsed,
            }),
          );
        });
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind test server");
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(() => {
    for (const h of handles.splice(0)) h.close();
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("parameterizes numeric IDs, UUIDs, and multi-parameter paths cleanly", () => {
    expect(parameterizePath("/items/12345/checkout").pattern).toBe(
      "/items/{id}/checkout",
    );
    expect(
      parameterizePath(
        "/users/550e8400-e29b-41d4-a716-446655440000/orders/987",
      ).pattern,
    ).toBe("/users/{user_id}/orders/{order_id}");

    const clusters = clusterUrlsToRouteTemplates(
      [
        "https://shop.test/items/10/checkout",
        "https://shop.test/items/20/checkout",
        "https://shop.test/static/app.js",
        "https://other.test/ignored/1",
      ],
      "shop.test",
    );
    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.pattern).toBe("/items/{id}/checkout");
    expect(clusters[0]?.hitCount).toBe(2);
  });

  it("records a live Playwright session with HAR + accessibility snapshot and compiles a draft manifest into SQLite", async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "yaweb-rec-"));
    tempDirs.push(outDir);

    const recorded = await recordSession({
      url: `${baseUrl}/items/42/checkout`,
      site: "127.0.0.1",
      outDir,
      headless: true,
      onPage: async (page) => {
        await page.getByLabel("Guest Name").fill("Grace Hopper");
        await page.getByLabel("Guests").fill("3");
        await page.getByTestId("submit-booking").click();
        await page.locator("#status").waitFor({ state: "visible" });
        await page.waitForFunction(
          () => document.getElementById("status")?.textContent === "confirmed",
        );
      },
    });

    expect(fs.existsSync(recorded.traceZipPath)).toBe(true);
    expect(fs.existsSync(recorded.harPath)).toBe(true);
    expect(fs.existsSync(recorded.accessibilityPath)).toBe(true);
    expect(recorded.formsCaptured).toBe(1);

    const handle = openDatabase(":memory:");
    handles.push(handle);

    const compiled = compileTrace({
      tracePath: recorded.traceZipPath,
      site: "127.0.0.1",
      dbHandle: handle,
    });

    expect(compiled.site.domain).toBe("127.0.0.1");
    expect(compiled.routeTemplates.map((r) => r.pattern)).toContain(
      "/items/{id}/checkout",
    );
    expect(compiled.routeTemplates.map((r) => r.pattern)).toContain(
      "/api/bookings",
    );
    expect(compiled.manifests).toHaveLength(1);

    const draft = compiled.manifests[0]!;
    expect(draft.status).toBe("draft");
    expect(draft.action_name).toBe("create_bookings");
    expect(draft.side_effect).toBe("write_reversible");
    expect(draft.input_schema.properties).toHaveProperty("guest_name");
    expect(draft.input_schema.properties).toHaveProperty("guests");
    expect(draft.execution_plan.kind).toBe("http");
    if (draft.execution_plan.kind === "http") {
      expect(draft.execution_plan.method).toBe("POST");
      expect(draft.execution_plan.fallback?.kind).toBe("playwright");
    }

    // Verify persisted in SQLite
    expect(listManifests(handle, { status: "draft" })).toHaveLength(1);
    expect(listRouteTemplatesBySite(handle, compiled.site.id).length).toBeGreaterThanOrEqual(2);
  });
});
