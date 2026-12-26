import crypto from "node:crypto";
import http from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { openDatabase, type DatabaseHandle } from "../../db/client.js";
import {
  insertActionManifest,
  listReceipts,
  upsertSite,
} from "../../db/queries.js";
import { verifyReceiptSignature } from "../../utils/crypto.js";
import {
  ApprovalRequiredError,
  IdempotencyConflictError,
} from "../../utils/error.js";
import { ActionRunner } from "./action-runner.js";

describe("ActionRunner: execution, idempotency, fallback, verification & receipts", () => {
  let server: http.Server;
  let baseUrl: string;
  let bookingPostCount = 0;
  let failApiEndpoint = false;
  const handles: DatabaseHandle[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (req.method === "POST" && url.pathname === "/api/bookings") {
        bookingPostCount += 1;
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const parsed = JSON.parse(body || "{}");
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              status: "confirmed",
              bookingNumber: bookingPostCount,
              guest: parsed.guest_name,
              guests: parsed.guests,
            }),
          );
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/flaky-item") {
        if (failApiEndpoint) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "drifted" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, title: "API Widget" }));
        return;
      }

      if (req.method === "GET" && url.pathname === "/ui/item") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html>
            <head><title>Widget Page</title></head>
            <body>
              <h1 data-testid="item-title">Browser Fallback Widget</h1>
              <span class="badge-ready">Available</span>
            </body>
          </html>`);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/charge") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ charged: true }));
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
    bookingPostCount = 0;
    failApiEndpoint = false;
    for (const h of handles.splice(0)) h.close();
  });

  it("executes a write action once with idempotency_key, returns cached receipt on replay, and writes signed execution_receipts", async () => {
    const handle = openDatabase(":memory:");
    handles.push(handle);

    const site = upsertSite(handle, {
      domain: "book.test",
      displayName: "Book Test",
    });

    insertActionManifest(handle, {
      id: crypto.randomUUID(),
      site_id: site.id,
      action_name: "create_booking",
      version: 1,
      side_effect: "write_reversible",
      status: "published",
      input_schema: {
        type: "object",
        properties: {
          guest_name: { type: "string" },
          guests: { type: "integer", default: 2 },
        },
        required: ["guest_name"],
      },
      execution_plan: {
        kind: "http",
        method: "POST",
        url: `${baseUrl}/api/bookings`,
        contentType: "json",
        body: {
          guest_name: "{{guest_name}}",
          guests: "{{guests}}",
        },
      },
      verify_rules: [
        { kind: "http_status", expected: 201 },
        { kind: "json_path_equals", path: "$.status", expected: "confirmed" },
      ],
    });

    const runner = new ActionRunner(handle, {
      signingSecret: "test-signing-secret-0123456789abcdef",
    });

    const first = await runner.execute({
      domain: "book.test",
      actionName: "create_booking",
      actorId: "agent-007",
      idempotencyKey: "booking-idem-1",
      input: { guest_name: "Alan Turing", guests: 4 },
    });

    expect(first.verified).toBe(true);
    expect(first.replayed).toBe(false);
    expect(first.executionMode).toBe("api");
    expect(bookingPostCount).toBe(1);
    expect((first.data as { guests: number }).guests).toBe(4);

    // Replay with identical idempotency_key & payload -> executes ONCE total!
    const replay = await runner.execute({
      domain: "book.test",
      actionName: "create_booking",
      actorId: "agent-007",
      idempotencyKey: "booking-idem-1",
      input: { guests: 4, guest_name: "Alan Turing" }, // different key order, same canonical hash!
    });

    expect(replay.replayed).toBe(true);
    expect(replay.receiptId).toBe(first.receiptId);
    expect(bookingPostCount).toBe(1);

    // Reusing same key with different payload throws IdempotencyConflictError
    await expect(
      runner.execute({
        domain: "book.test",
        actionName: "create_booking",
        actorId: "agent-007",
        idempotencyKey: "booking-idem-1",
        input: { guest_name: "Different Person", guests: 1 },
      }),
    ).rejects.toThrow(IdempotencyConflictError);

    // Verify receipt stored in SQLite and signature valid
    const receipts = listReceipts(handle);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.verified).toBe(1);
    expect(receipts[0]?.idempotencyKey).toBe("booking-idem-1");
    expect(
      verifyReceiptSignature(
        {
          receiptId: first.receiptId,
          manifestId: first.manifestId,
          manifestVersion: first.manifestVersion,
          actorId: "agent-007",
          inputHash: receipts[0]!.inputHash,
          executionMode: "api",
          verified: true,
          rules: first.verifyDetails.rules.map((r) => ({
            kind: r.rule.kind,
            passed: r.passed,
          })),
        },
        first.signature,
        "test-signing-secret-0123456789abcdef",
      ),
    ).toBe(true);
  });

  it("falls back from HTTP to Playwright when API drifts and verifies DOM extraction", async () => {
    const handle = openDatabase(":memory:");
    handles.push(handle);

    const site = upsertSite(handle, {
      domain: "fallback.test",
      displayName: "Fallback Test",
    });

    insertActionManifest(handle, {
      id: crypto.randomUUID(),
      site_id: site.id,
      action_name: "get_widget",
      version: 1,
      side_effect: "read",
      status: "published",
      input_schema: {
        type: "object",
        properties: {},
      },
      execution_plan: {
        kind: "http",
        method: "GET",
        url: `${baseUrl}/api/flaky-item`,
        fallback: {
          kind: "playwright",
          url: `${baseUrl}/ui/item`,
          steps: [
            {
              action: "extract_text",
              locator: { strategy: "testid", testId: "item-title" },
              as: "title",
            },
          ],
        },
      },
      verify_rules: [
        { kind: "http_status", expected: 200 },
        { kind: "url_matches", pattern: "/(api/flaky-item|ui/item)$" },
      ],
    });

    failApiEndpoint = true;
    const runner = new ActionRunner(handle);
    const res = await runner.execute({
      domain: "fallback.test",
      actionName: "get_widget",
      actorId: "agent-fallback",
    });

    expect(res.verified).toBe(true);
    expect(res.executionMode).toBe("browser");
    expect(res.verifyDetails.fallbackUsed).toBe(true);
    expect(res.data).toEqual({ title: "Browser Fallback Widget" });
  });

  it("blocks write_irreversible without approval token and allows with valid token", async () => {
    const handle = openDatabase(":memory:");
    handles.push(handle);

    const site = upsertSite(handle, {
      domain: "pay.test",
      displayName: "Pay Test",
    });

    insertActionManifest(handle, {
      id: crypto.randomUUID(),
      site_id: site.id,
      action_name: "charge_card",
      version: 1,
      side_effect: "write_irreversible",
      status: "published",
      input_schema: {
        type: "object",
        properties: { amount: { type: "integer" } },
        required: ["amount"],
      },
      execution_plan: {
        kind: "http",
        method: "POST",
        url: `${baseUrl}/api/charge`,
        body: { amount: "{{amount}}" },
      },
      verify_rules: [
        { kind: "http_status", expected: 200 },
        { kind: "json_path_equals", path: "$.charged", expected: true },
      ],
    });

    const runner = new ActionRunner(handle, { approvalToken: "secret-ok" });

    await expect(
      runner.execute({
        domain: "pay.test",
        actionName: "charge_card",
        input: { amount: 5000 },
      }),
    ).rejects.toThrow(ApprovalRequiredError);

    const approved = await runner.execute({
      domain: "pay.test",
      actionName: "charge_card",
      input: { amount: 5000 },
      approvalToken: "secret-ok",
      idempotencyKey: "charge-1",
    });
    expect(approved.verified).toBe(true);
    expect(approved.data).toEqual({ charged: true });
  });
});
