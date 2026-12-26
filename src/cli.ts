#!/usr/bin/env node
import { openDatabase } from "./db/client.js";
import { listManifests, updateManifestStatus } from "./db/queries.js";
import type { ManifestStatus } from "./lib/manifest-schema.js";
import { compileTrace } from "./service/indexer/compiler.js";
import { recordSession } from "./service/indexer/recorder.js";
import { Logger } from "./utils/logger.js";

const logger = new Logger("CLI");

function parseArgs(argv: string[]): {
  positionals: string[];
  flags: Record<string, string | boolean>;
} {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function getStringFlag(
  flags: Record<string, string | boolean>,
  key: string,
): string | undefined {
  const val = flags[key];
  return typeof val === "string" ? val : undefined;
}

function printHelp(): void {
  console.log(`yaweb (OpenAgentWeb) Indexer CLI

Usage:
  yaweb record <url> [--site <domain>] [--out <dir>] [--headed] [--duration <ms>]
  yaweb compile <trace.zip|file.har> [--site <domain>] [--action <name>] [--all] [--db <path>]
  yaweb list [--site <domain>] [--status <draft|verified|published|deprecated>] [--db <path>]
  yaweb publish <manifest-id> [--db <path>]
`);
}

async function main(): Promise<void> {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const command = positionals[0];

  if (!command || command === "help" || flags.help) {
    printHelp();
    return;
  }

  switch (command) {
    case "record": {
      const url = positionals[1];
      if (!url) {
        console.error("Error: record requires a <url> argument");
        process.exit(1);
      }
      const durationStr = getStringFlag(flags, "duration");
      const result = await recordSession({
        url,
        site: getStringFlag(flags, "site"),
        outDir: getStringFlag(flags, "out"),
        headless: !Boolean(flags.headed),
        durationMs: durationStr ? Number(durationStr) : undefined,
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    case "compile": {
      const tracePath = positionals[1];
      if (!tracePath) {
        console.error("Error: compile requires a <trace.zip> or <.har> path");
        process.exit(1);
      }
      const result = compileTrace({
        tracePath,
        site: getStringFlag(flags, "site"),
        actionName: getStringFlag(flags, "action"),
        compileAll: Boolean(flags.all),
        databasePath: getStringFlag(flags, "db"),
      });
      console.log(
        JSON.stringify(
          {
            site: result.site.domain,
            routeTemplates: result.routeTemplates.map((r) => r.pattern),
            manifests: result.manifests.map((m) => ({
              id: m.id,
              action_name: m.action_name,
              version: m.version,
              status: m.status,
              side_effect: m.side_effect,
              kind: m.execution_plan.kind,
            })),
          },
          null,
          2,
        ),
      );
      return;
    }

    case "list": {
      const handle = openDatabase(getStringFlag(flags, "db"));
      try {
        const rows = listManifests(handle, {
          domain: getStringFlag(flags, "site"),
          status: getStringFlag(flags, "status") as ManifestStatus | undefined,
        });
        console.log(
          JSON.stringify(
            rows.map(({ site, manifest }) => ({
              id: manifest.id,
              tool: `${site.domain}.${manifest.action_name}`,
              version: manifest.version,
              status: manifest.status,
              side_effect: manifest.side_effect,
              kind: manifest.execution_plan.kind,
              drift_score: manifest.drift_score,
            })),
            null,
            2,
          ),
        );
      } finally {
        handle.close();
      }
      return;
    }

    case "publish": {
      const manifestId = positionals[1];
      if (!manifestId) {
        console.error("Error: publish requires a <manifest-id>");
        process.exit(1);
      }
      const handle = openDatabase(getStringFlag(flags, "db"));
      try {
        const updated = updateManifestStatus(handle, manifestId, "published");
        logger.log(
          `Published manifest ${updated.action_name} v${updated.version} (${updated.id})`,
        );
        console.log(JSON.stringify(updated, null, 2));
      } finally {
        handle.close();
      }
      return;
    }

    default:
      console.error(`Unknown command: ${command}`);
      printHelp();
      process.exit(1);
  }
}

main().catch((err) => {
  logger.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
