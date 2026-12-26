import { runCanaryChecks } from "../src/service/canary/canary.js";
import { Logger } from "../src/utils/logger.js";

const logger = new Logger("CANARY");

function parseCliFlags(argv: string[]): {
  db?: string | undefined;
  includeDrafts: boolean;
  windowSize?: number | undefined;
  useTempCopy: boolean;
} {
  let db: string | undefined;
  let includeDrafts = false;
  let windowSize: number | undefined;
  let useTempCopy = true;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--db" && argv[i + 1]) {
      db = argv[++i];
    } else if (arg === "--include-drafts") {
      includeDrafts = true;
    } else if (arg === "--window" && argv[i + 1]) {
      windowSize = Number(argv[++i]);
    } else if (arg === "--no-temp-copy") {
      useTempCopy = false;
    }
  }
  return { db, includeDrafts, windowSize, useTempCopy };
}

async function main(): Promise<void> {
  const flags = parseCliFlags(process.argv.slice(2));
  const summary = await runCanaryChecks({
    databasePath: flags.db,
    includeDrafts: flags.includeDrafts,
    windowSize: flags.windowSize,
    useTempCopy: flags.useTempCopy,
  });

  console.log(JSON.stringify(summary, null, 2));

  if (summary.failed > 0) {
    logger.warn(
      `Canary run detected ${summary.failed}/${summary.totalChecked} failing read actions`,
    );
    process.exitCode = 1;
  } else {
    logger.log(
      `Canary run healthy (${summary.passed}/${summary.totalChecked} passed)`,
    );
  }
}

const isDirectExecution =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));

if (isDirectExecution) {
  main().catch((err) => {
    logger.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
