#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { closeDatabase, openDatabase } from "./db/client.js";
import { YawebMcpServer } from "./service/mcp/mcp-server.js";
import { Logger, setLoggerStderrMode } from "./utils/logger.js";

// Keep stdout clean for MCP JSON-RPC frames
setLoggerStderrMode(true);

const logger = new Logger("MCP");

async function main(): Promise<void> {
  const handle = openDatabase();
  const mcp = new YawebMcpServer(handle);
  const transport = new StdioServerTransport();

  await mcp.server.connect(transport);
  mcp.markConnected(true);
  mcp.startPolling();

  logger.log(
    `yaweb MCP stdio server ready (${mcp.getRegisteredToolNames().length} published tools)`,
  );

  const shutdown = async () => {
    mcp.stopPolling();
    mcp.markConnected(false);
    await mcp.server.close().catch(() => {});
    handle.close();
    closeDatabase();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  logger.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
