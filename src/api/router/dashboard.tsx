import { Hono } from "hono";
import { tailwind } from "hono-tailwind";
import type { DatabaseHandle } from "../../db/client.js";
import {
  getDashboardStats,
  listManifests,
  listReceipts,
  listRecentDriftChecks,
  updateManifestStatus,
} from "../../db/queries.js";
import { runCanaryChecks } from "../../service/canary/canary.js";
import { ENV } from "../../utils/env.js";

function StatCard({ title, value }: { title: string; value: string | number }) {
  return (
    <div class="bg-secondary-background p-4 rounded-box flex-1 text-center min-w-35 border border-border-foreground hover:border-accent transition-colors duration-300">
      <div class="text-xs text-secondary-foreground uppercase tracking-wider">
        {title}
      </div>
      <div class="text-xl font-bold mt-1">{value}</div>
    </div>
  );
}

function MetricBadge({
  label,
  value,
  type,
}: {
  label: string;
  value: string | number;
  type: "success" | "fail" | "neutral";
}) {
  const colors =
    type === "success"
      ? "bg-green-500/20 text-green-400"
      : type === "fail"
        ? "bg-red-500/20 text-red-400"
        : "bg-foreground/20 text-foreground";
  return (
    <div
      class={`inline-flex items-center gap-2 px-3 py-1 rounded-box ${colors}`}
    >
      <span class="text-xs uppercase">{label}</span>
      <span class="font-bold">{value}</span>
    </div>
  );
}

function ProgressBar({ value, max }: { value: number; max: number }) {
  const percent = Math.min((value / max) * 100, 100);
  const color =
    percent > 80
      ? "bg-red-500"
      : percent > 40
        ? "bg-yellow-500"
        : "bg-green-500";
  return (
    <div class="w-24 bg-background rounded-full h-2 overflow-hidden">
      <div
        class={`h-full ${color} transition-all duration-500`}
        style={{ width: `${percent}%` }}
      ></div>
    </div>
  );
}

function SectionHeader({
  title,
  subtitle,
}: {
  title: string;
  subtitle?: string;
}) {
  return (
    <div class="mb-4">
      <h2 class="text-lg font-semibold text-foreground">{title}</h2>
      {subtitle && (
        <p class="text-xs text-secondary-foreground mt-1">{subtitle}</p>
      )}
    </div>
  );
}

const tailwindPathIn = "./public/css/tailwind.css";
const tailwindPathOut = "./public/css/tailwind-style.css";
const tailwindPath = "/dashboard/tailwind.css";

export function createDashboardRouter(handle: DatabaseHandle): Hono {
  const dashboard = new Hono();

  dashboard.use(
    "/tailwind.css",
    tailwind({
      in: tailwindPathIn,
      out: process.env.NODE_ENV === "production" ? tailwindPathOut : "",
      cacheControl:
        process.env.NODE_ENV === "production"
          ? "public, max-age=86400"
          : "no-cache",
    }),
  );

  dashboard.get("/", async (c) => {
    const DEBUG_KEY = ENV.DEBUG_KEY;
    const userKey = c.req.query("key");

    if (userKey !== DEBUG_KEY) {
      return c.text("Unauthorized", 403);
    }

    const publishId = c.req.query("publish");
    if (publishId) {
      updateManifestStatus(handle, publishId, "published");
      return c.redirect(`/dashboard?key=${encodeURIComponent(userKey)}`);
    }

    if (c.req.query("canary") !== undefined) {
      await runCanaryChecks({ dbHandle: handle });
      return c.redirect(`/dashboard?key=${encodeURIComponent(userKey)}`);
    }

    const stats = getDashboardStats(handle);
    const manifests = listManifests(handle);
    const receipts = listReceipts(handle, { limit: 15 });
    const driftChecks = listRecentDriftChecks(handle, { limit: 15 });
    const journalMode = String(
      handle.sqlite.pragma("journal_mode", { simple: true }),
    ).toUpperCase();

    const verifyRate =
      stats.totalReceipts > 0
        ? `${((stats.verifiedReceipts / stats.totalReceipts) * 100).toFixed(1)}%`
        : "N/A";
    const canaryPass = stats.totalDriftChecks - stats.failedDriftChecks;

    return c.html(
      <html>
        <head>
          <link rel="preload" href={tailwindPath} as="style" />
          <link rel="stylesheet" href={tailwindPath}></link>
          <meta charset="UTF-8" />
          <meta
            name="viewport"
            content="width=device-width, initial-scale=1.0"
          />
          <title>yaweb dashboard</title>
          <style>{`
            @keyframes fadeIn {
              from { opacity: 0; transform: translateY(10px); }
              to { opacity: 1; transform: translateY(0); }
            }
            .fade-in {
              animation: fadeIn 0.3s ease-out forwards;
            }
            tr:hover td {
              background-color: rgba(230, 124, 153, 0.08);
            }
          `}</style>
        </head>
        <body class="bg-background text-foreground font-sans p-4 flex justify-center">
          <div class="w-full max-w-5xl fade-in">
            <div class="flex justify-center mb-10 mt-4">
              <div class="relative">
                <div class="absolute w-10 h-10 bg-foreground -top-3 -left-3"></div>
                <h1 class="relative z-10 bg-background px-6 py-2 text-4xl sm:text-5xl font-bold">
                  yaweb dashboard
                </h1>
                <div class="absolute w-10 h-10 bg-foreground -bottom-3 -right-3"></div>
              </div>
            </div>

            <section class="mb-10">
              <SectionHeader
                title="Action Index Stats"
                subtitle="SQLite WAL store overview"
              />
              <div class="flex flex-wrap gap-3 mb-4">
                <MetricBadge label="SQLite Mode" value={journalMode} type="neutral" />
                <MetricBadge
                  label="Verified Receipts"
                  value={verifyRate}
                  type={stats.failedReceipts === 0 ? "success" : "fail"}
                />
                <MetricBadge
                  label="Canary Pass"
                  value={canaryPass.toLocaleString()}
                  type="success"
                />
                <MetricBadge
                  label="Canary Fail"
                  value={stats.failedDriftChecks.toLocaleString()}
                  type={stats.failedDriftChecks > 0 ? "fail" : "neutral"}
                />
              </div>
              <div class="flex flex-wrap gap-4">
                <StatCard title="Sites" value={stats.totalSites.toLocaleString()} />
                <StatCard title="Routes" value={stats.totalRoutes.toLocaleString()} />
                <StatCard
                  title="Published Actions"
                  value={stats.publishedManifests.toLocaleString()}
                />
                <StatCard title="Drafts" value={stats.draftManifests.toLocaleString()} />
                <StatCard
                  title="Receipts"
                  value={stats.totalReceipts.toLocaleString()}
                />
              </div>
            </section>

            <section class="mb-10">
              <div class="flex items-center justify-between mb-4">
                <SectionHeader
                  title="Action Manifests"
                  subtitle="Versioned contracts & rolling drift telemetry"
                />
                <a
                  href={`/dashboard?key=${encodeURIComponent(userKey)}&canary=true`}
                  class="inline-block bg-accent px-4 py-2 rounded-box text-sm font-semibold hover:opacity-90 transition-opacity"
                >
                  Run Canary Checks
                </a>
              </div>
              <div class="overflow-x-auto bg-secondary-background rounded-box border border-border-foreground">
                <table class="w-full text-sm">
                  <thead>
                    <tr class="border-b border-border-foreground bg-background">
                      <th class="text-left p-3">Tool Name</th>
                      <th class="text-left p-3">Ver</th>
                      <th class="text-left p-3">Side Effect</th>
                      <th class="text-left p-3">Mode</th>
                      <th class="text-left p-3">Status</th>
                      <th class="text-left p-3">Drift Score</th>
                      <th class="text-left p-3">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {manifests.length === 0 ? (
                      <tr>
                        <td
                          colSpan={7}
                          class="p-6 text-center text-secondary-foreground"
                        >
                          No manifests indexed yet. Run npm run seed or indexer compile.
                        </td>
                      </tr>
                    ) : (
                      manifests.map(({ site, manifest }) => (
                        <tr
                          key={manifest.id}
                          class="border-b border-border-foreground last:border-b-0"
                        >
                          <td class="p-3 font-mono text-xs text-accent">
                            {site.domain}.{manifest.action_name}
                          </td>
                          <td class="p-3">v{manifest.version}</td>
                          <td class="p-3">
                            <span
                              class={`px-2 py-1 rounded text-xs ${
                                manifest.side_effect === "read"
                                  ? "bg-green-500/20 text-green-400"
                                  : manifest.side_effect === "write_reversible"
                                    ? "bg-yellow-500/20 text-yellow-300"
                                    : "bg-red-500/20 text-red-400"
                              }`}
                            >
                              {manifest.side_effect}
                            </span>
                          </td>
                          <td class="p-3 font-mono text-xs">
                            {manifest.execution_plan.kind}
                          </td>
                          <td class="p-3 uppercase text-xs font-semibold">
                            {manifest.status}
                          </td>
                          <td class="p-3">
                            <div class="flex items-center gap-2">
                              <ProgressBar value={manifest.drift_score} max={100} />
                              <span class="text-xs font-mono">
                                {manifest.drift_score.toFixed(0)}%
                              </span>
                            </div>
                          </td>
                          <td class="p-3">
                            {manifest.status !== "published" ? (
                              <a
                                href={`/dashboard?key=${encodeURIComponent(userKey)}&publish=${encodeURIComponent(manifest.id)}`}
                                class="text-xs px-3 py-1 rounded bg-green-600 hover:bg-green-700 font-medium"
                              >
                                Publish
                              </a>
                            ) : (
                              <span class="text-xs text-secondary-foreground">
                                Active
                              </span>
                            )}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>

            <section class="mb-10">
              <SectionHeader
                title="Recent Execution Receipts"
                subtitle="Append-only signed proof of execution and post-condition verification"
              />
              <div class="overflow-x-auto bg-secondary-background rounded-box border border-border-foreground">
                <table class="w-full text-sm">
                  <thead>
                    <tr class="border-b border-border-foreground bg-background">
                      <th class="text-left p-3">Receipt ID</th>
                      <th class="text-left p-3">Actor</th>
                      <th class="text-left p-3">Mode</th>
                      <th class="text-left p-3">Verified</th>
                      <th class="text-left p-3">Duration</th>
                      <th class="text-left p-3">Idempotency Key</th>
                      <th class="text-left p-3">Created</th>
                    </tr>
                  </thead>
                  <tbody>
                    {receipts.length === 0 ? (
                      <tr>
                        <td
                          colSpan={7}
                          class="p-6 text-center text-secondary-foreground"
                        >
                          No executions recorded yet
                        </td>
                      </tr>
                    ) : (
                      receipts.map((r) => (
                        <tr
                          key={r.id}
                          class="border-b border-border-foreground last:border-b-0"
                        >
                          <td class="p-3 font-mono text-xs">
                            {r.id.slice(0, 8)}...
                          </td>
                          <td class="p-3 text-xs">{r.actorId}</td>
                          <td class="p-3 font-mono text-xs">{r.executionMode}</td>
                          <td class="p-3">
                            <span
                              class={`px-2 py-1 rounded text-xs ${
                                r.verified === 1
                                  ? "bg-green-500/20 text-green-400"
                                  : "bg-red-500/20 text-red-400"
                              }`}
                            >
                              {r.verified === 1 ? "VERIFIED" : "FAILED"}
                            </span>
                          </td>
                          <td class="p-3 font-mono text-xs">{r.durationMs}ms</td>
                          <td class="p-3 font-mono text-xs text-secondary-foreground">
                            {r.idempotencyKey ?? "—"}
                          </td>
                          <td class="p-3 text-xs text-secondary-foreground">
                            {r.createdAt}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>

            <section class="mb-10">
              <SectionHeader
                title="Canary Drift Checks"
                subtitle="Latest read-only verification runs"
              />
              <div class="overflow-x-auto bg-secondary-background rounded-box border border-border-foreground">
                <table class="w-full text-sm">
                  <thead>
                    <tr class="border-b border-border-foreground bg-background">
                      <th class="text-left p-3">Check ID</th>
                      <th class="text-left p-3">Manifest</th>
                      <th class="text-left p-3">Status</th>
                      <th class="text-left p-3">Failure Reason</th>
                      <th class="text-left p-3">Checked At</th>
                    </tr>
                  </thead>
                  <tbody>
                    {driftChecks.length === 0 ? (
                      <tr>
                        <td
                          colSpan={5}
                          class="p-6 text-center text-secondary-foreground"
                        >
                          No canary checks recorded yet
                        </td>
                      </tr>
                    ) : (
                      driftChecks.map((check) => (
                        <tr
                          key={check.id}
                          class="border-b border-border-foreground last:border-b-0"
                        >
                          <td class="p-3 font-mono text-xs">
                            {check.id.slice(0, 8)}...
                          </td>
                          <td class="p-3 font-mono text-xs">
                            {check.manifestId.slice(0, 8)}...
                          </td>
                          <td class="p-3">
                            <span
                              class={`px-2 py-1 rounded text-xs ${
                                check.passed === 1
                                  ? "bg-green-500/20 text-green-400"
                                  : "bg-red-500/20 text-red-400"
                              }`}
                            >
                              {check.passed === 1 ? "PASS" : "DRIFT"}
                            </span>
                          </td>
                          <td class="p-3 text-xs text-secondary-foreground">
                            {check.failureReason ?? "—"}
                          </td>
                          <td class="p-3 text-xs text-secondary-foreground">
                            {check.checkedAt}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        </body>
      </html>,
    );
  });

  return dashboard;
}
