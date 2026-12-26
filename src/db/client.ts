import Database from "better-sqlite3";
import {
  drizzle,
  type BetterSQLite3Database,
} from "drizzle-orm/better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_DATABASE_PATH,
  SQLITE_BUSY_TIMEOUT_MS,
} from "../utils/constant.js";
import { ENV } from "../utils/env.js";
import { Logger } from "../utils/logger.js";
import * as schema from "./schema/index.js";

const logger = new Logger("DB");

export type DrizzleDb = BetterSQLite3Database<typeof schema>;

export interface DatabaseHandle {
  sqlite: Database.Database;
  db: DrizzleDb;
  path: string;
  close: () => void;
}

function resolveSchemaSqlPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, "../../db/schema.sql"),
    path.resolve(process.cwd(), "db/schema.sql"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Could not locate db/schema.sql. Checked: ${candidates.join(", ")}`,
  );
}

export function openDatabase(dbPath?: string): DatabaseHandle {
  const targetPath =
    dbPath ?? process.env.DATABASE_PATH ?? ENV.DATABASE_PATH ?? DEFAULT_DATABASE_PATH;
  const isMemory = targetPath === ":memory:";
  const resolvedPath = isMemory ? ":memory:" : path.resolve(targetPath);

  if (!isMemory) {
    const dir = path.dirname(resolvedPath);
    fs.mkdirSync(dir, { recursive: true });
  }

  const sqlite = new Database(resolvedPath);

  if (!isMemory) {
    sqlite.pragma("journal_mode = WAL");
  }
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);

  const schemaSqlPath = resolveSchemaSqlPath();
  const schemaSql = fs.readFileSync(schemaSqlPath, "utf8");
  sqlite.exec(schemaSql);

  const db = drizzle(sqlite, { schema });

  logger.debug(`SQLite ready at ${resolvedPath}`);

  return {
    sqlite,
    db,
    path: resolvedPath,
    close: () => {
      if (sqlite.open) {
        sqlite.close();
      }
    },
  };
}

let defaultHandle: DatabaseHandle | null = null;

export function getDatabase(): DatabaseHandle {
  if (!defaultHandle || !defaultHandle.sqlite.open) {
    defaultHandle = openDatabase();
  }
  return defaultHandle;
}

export function closeDatabase(): void {
  if (defaultHandle) {
    defaultHandle.close();
    defaultHandle = null;
  }
}
