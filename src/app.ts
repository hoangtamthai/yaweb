import { Hono } from "hono";
import { cors } from "hono/cors";
import { createApiRouter } from "./api/router/api.js";
import { createDashboardRouter } from "./api/router/dashboard.js";
import { createDemoRouter } from "./api/router/demo.js";
import { createMcpHttpRouter } from "./api/router/mcp.js";
import { createPublicRouter } from "./api/router/public.js";
import type { DatabaseHandle } from "./db/client.js";
import { getDashboardStats } from "./db/queries.js";
import type { ActionRunnerOptions } from "./service/runner/action-runner.js";
import { ActionRunner } from "./service/runner/action-runner.js";
import { API } from "./utils/constant.js";
import { Logger } from "./utils/logger.js";

const logger = new Logger("SERVER");

export function createApp(
  handle: DatabaseHandle,
  runnerOptions?: ActionRunnerOptions,
): Hono {
  const app = new Hono();
  const runner = new ActionRunner(handle, runnerOptions);

  app.use("*", cors());

  app.get("/health", (c) => {
    const stats = getDashboardStats(handle);
    const journalMode = String(
      handle.sqlite.pragma("journal_mode", { simple: true }),
    );
    return c.json({
      status: "ok",
      service: "yaweb",
      sqlite: {
        mode: journalMode,
        publishedManifests: stats.publishedManifests,
        sites: stats.totalSites,
      },
    });
  });

  app.route(`/${API}`, createApiRouter(handle, runner));
  app.route("/mcp", createMcpHttpRouter(handle, runnerOptions));
  app.route("/demo", createDemoRouter());
  app.route("/dashboard", createDashboardRouter(handle));
  app.route("/", createPublicRouter());

  app.onError((err, c) => {
    logger.error(`${err}`);
    return c.json({ error: "Internal Server Error" }, 500);
  });

  return app;
}
