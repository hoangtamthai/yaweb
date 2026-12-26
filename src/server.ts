import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { closeDatabase, getDatabase } from "./db/client.js";
import { ENV } from "./utils/env.js";
import { Logger } from "./utils/logger.js";

const logger = new Logger("SERVER");
const HOST = "0.0.0.0";
const PORT = ENV.PORT;

const dbHandle = getDatabase();
const app = createApp(dbHandle);

try {
  serve({ fetch: app.fetch, port: PORT, hostname: HOST }, () => {
    logger.log(`yaweb running on http://${HOST}:${PORT}`);
    logger.log(`REST API:  http://${ENV.DOMAIN}:${PORT}/api/manifests`);
    logger.log(`MCP HTTP:  http://${ENV.DOMAIN}:${PORT}/mcp`);
    logger.log(`Dashboard: http://${ENV.DOMAIN}:${PORT}/dashboard?key=${ENV.DEBUG_KEY}`);
  });
} catch (error) {
  logger.error(`Fail to start | ${error}`);
}

process.on("unhandledRejection", (reason) => {
  logger.error(`UNHANDLED_REJECTION | Reason: ${reason}`);
});
process.on("uncaughtException", (err) => {
  logger.error(`UNCAUGHT_EXCEPTION | ${err}`);
});
process.on("SIGTERM", () => {
  logger.log("SIGTERM");
  closeDatabase();
  process.exit(0);
});
process.on("SIGINT", () => {
  logger.log("SIGINT");
  closeDatabase();
  process.exit(0);
});
