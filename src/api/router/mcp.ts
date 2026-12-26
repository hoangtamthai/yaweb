import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono } from "hono";
import type { DatabaseHandle } from "../../db/client.js";
import {
  YawebMcpServer,
  type YawebMcpServerOptions,
} from "../../service/mcp/mcp-server.js";

export function createMcpHttpRouter(
  handle: DatabaseHandle,
  options?: YawebMcpServerOptions,
): Hono {
  const router = new Hono();

  router.all("/", async (c) => {
    const mcp = new YawebMcpServer(handle, options);
    const transport = new WebStandardStreamableHTTPServerTransport();
    await mcp.server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw);
    } finally {
      await mcp.server.close().catch(() => {});
    }
  });

  return router;
}
