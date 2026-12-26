import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import crypto from "node:crypto";
import http from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { seedDatabase } from "../../db/seed.js";
import { openDatabase, type DatabaseHandle } from "../../db/client.js";
import {
  insertActionManifest,
  updateManifestStatus,
} from "../../db/queries.js";
import { createDemoRouter } from "../../api/router/demo.js";
import { YawebMcpServer } from "./mcp-server.js";

describe("YawebMcpServer: MCP tool listing, execution, approval gate & dynamic refresh", () => {
  let server: http.Server;
  let baseUrl: string;
  const handles: DatabaseHandle[] = [];

  beforeAll(async () => {
    const demoRouter = createDemoRouter();
    server = http.createServer(async (req, res) => {
      const url = `http://127.0.0.1${req.url ?? "/"}`;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
      }
      const pathname = new URL(url).pathname.replace(/^\/demo/, "") || "/";
      const fetchReq = new Request(`http://127.0.0.1${pathname}`, {
        method: req.method ?? "GET",
        headers,
        ...(rawBody.length > 0 && req.method !== "GET" ? { body: rawBody } : {}),
      });
      const honoRes = await demoRouter.fetch(fetchReq);
      const respHeaders: Record<string, string> = {};
      honoRes.headers.forEach((value, key) => {
        respHeaders[key] = value;
      });
      res.writeHead(honoRes.status, respHeaders);
      res.end(Buffer.from(await honoRes.arrayBuffer()));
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
    for (const h of handles.splice(0)) h.close();
  });

  it("lists published <domain>.<action_name> tools, calls read/write actions, blocks unapproved write_irreversible, and refreshes on publish", async () => {
    const handle = openDatabase(":memory:");
    handles.push(handle);

    const seeded = seedDatabase(handle, baseUrl);
    const mcp = new YawebMcpServer(handle, {
      approvalToken: "approve-123",
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcp.server.connect(serverTransport);
    mcp.markConnected(true);

    const client = new Client({ name: "test-agent", version: "1.0.0" });
    await client.connect(clientTransport);

    // 1. List tools
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "demo.yaweb.local.charge_payment",
      "demo.yaweb.local.create_booking",
      "demo.yaweb.local.get_item",
    ]);

    // 2. Call seeded READ tool
    const readRes = await client.callTool({
      name: "demo.yaweb.local.get_item",
      arguments: { id: "42" },
    });
    expect(readRes.isError).toBe(false);
    const readText = (readRes.content as Array<{ type: string; text: string }>)[0]!.text;
    const readReceipt = JSON.parse(readText);
    expect(readReceipt.verified).toBe(true);
    expect(readReceipt.data.item.name).toBe("Mechanical Action Keyboard");

    // 3. Call seeded WRITE_REVERSIBLE tool with idempotency key twice -> replay!
    const write1 = await client.callTool({
      name: "demo.yaweb.local.create_booking",
      arguments: {
        guest_name: "Ada",
        date: "2026-12-25",
        guests: 2,
        _idempotency_key: "mcp-book-1",
      },
    });
    expect(write1.isError).toBe(false);
    const w1Receipt = JSON.parse(
      (write1.content as Array<{ type: string; text: string }>)[0]!.text,
    );
    expect(w1Receipt.verified).toBe(true);
    expect(w1Receipt.replayed).toBe(false);

    const write2 = await client.callTool({
      name: "demo.yaweb.local.create_booking",
      arguments: {
        guest_name: "Ada",
        date: "2026-12-25",
        guests: 2,
        _idempotency_key: "mcp-book-1",
      },
    });
    const w2Receipt = JSON.parse(
      (write2.content as Array<{ type: string; text: string }>)[0]!.text,
    );
    expect(w2Receipt.replayed).toBe(true);
    expect(w2Receipt.receiptId).toBe(w1Receipt.receiptId);

    // 4. Reject write_irreversible without approval token
    const denied = await client.callTool({
      name: "demo.yaweb.local.charge_payment",
      arguments: {
        order_id: "ord-1",
        amount_cents: 2500,
      },
    });
    expect(denied.isError).toBe(true);
    const deniedPayload = JSON.parse(
      (denied.content as Array<{ type: string; text: string }>)[0]!.text,
    );
    expect(deniedPayload.message).toMatch(/write_irreversible/i);

    // 5. Succeed on write_irreversible WITH valid approval token
    const approved = await client.callTool({
      name: "demo.yaweb.local.charge_payment",
      arguments: {
        order_id: "ord-1",
        amount_cents: 2500,
        _approval_token: "approve-123",
        _idempotency_key: "mcp-charge-1",
      },
    });
    expect(approved.isError).toBe(false);
    const approvedReceipt = JSON.parse(
      (approved.content as Array<{ type: string; text: string }>)[0]!.text,
    );
    expect(approvedReceipt.verified).toBe(true);
    expect(approvedReceipt.data.charged).toBe(true);

    // 6. Dynamic refresh when a newly inserted draft is published
    const draft = insertActionManifest(handle, {
      id: crypto.randomUUID(),
      site_id: seeded.siteId,
      action_name: "lookup_item_v2",
      version: 1,
      side_effect: "read",
      status: "draft",
      input_schema: {
        type: "object",
        properties: { id: { type: "string", default: "101" } },
      },
      execution_plan: {
        kind: "http",
        method: "GET",
        url: `${baseUrl}/demo/items/{{id}}`,
      },
      verify_rules: [{ kind: "http_status", expected: 200 }],
    });

    // Draft should NOT appear yet
    const beforePublish = await client.listTools();
    expect(beforePublish.tools.map((t) => t.name)).not.toContain(
      "demo.yaweb.local.lookup_item_v2",
    );

    updateManifestStatus(handle, draft.id, "published");
    const afterPublish = await client.listTools();
    expect(afterPublish.tools.map((t) => t.name)).toContain(
      "demo.yaweb.local.lookup_item_v2",
    );

    // 7. Read MCP resources
    const resources = await client.listResources();
    expect(resources.resources.map((r) => r.uri)).toContain("yaweb://receipts/recent");
    const receiptsResource = await client.readResource({
      uri: "yaweb://receipts/recent",
    });
    const parsedReceipts = JSON.parse(
      (receiptsResource.contents[0] as { text: string }).text,
    );
    expect(parsedReceipts.length).toBeGreaterThanOrEqual(3);

    await client.close();
    await mcp.server.close();
  });
});
