import { Hono } from "hono";
import type { DatabaseHandle } from "../../db/client.js";
import type { ActionRunner } from "../../service/runner/action-runner.js";
import { createActionsController } from "../controller/actions-api.js";

export function createApiRouter(
  handle: DatabaseHandle,
  runner?: ActionRunner,
): Hono {
  const api = new Hono();
  const ctrl = createActionsController(handle, runner);

  api.get("/sites", (c) => ctrl.listSitesHandler(c));
  api.post("/sites", (c) => ctrl.upsertSiteHandler(c));

  api.get("/manifests", (c) => ctrl.listManifestsHandler(c));
  api.post("/manifests", (c) => ctrl.createManifestHandler(c));
  api.get("/manifests/:id", (c) => ctrl.getManifestHandler(c));
  api.post("/manifests/:id/publish", (c) => ctrl.publishManifestHandler(c));
  api.post("/manifests/:id/status", (c) => ctrl.updateManifestStatusHandler(c));

  api.post("/actions/:domain/:actionName/execute", (c) =>
    ctrl.executeActionHandler(c),
  );

  api.get("/receipts", (c) => ctrl.listReceiptsHandler(c));
  api.get("/receipts/:id", (c) => ctrl.getReceiptHandler(c));

  api.get("/drift", (c) => ctrl.listDriftHandler(c));
  api.post("/canary/run", (c) => ctrl.runCanaryHandler(c));

  return api;
}
