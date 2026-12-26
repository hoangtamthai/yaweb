import * as dotenv from "dotenv";
import { z } from "zod";

dotenv.config({ quiet: true });

export const envSchema = z.object({
  DATABASE_PATH: z.string().min(1).default("./data/openagentweb.db"),

  DISPLAY_NAME: z.string().default("yaweb"),
  DOMAIN: z.string().default("localhost"),
  PORT: z.coerce.number().int().positive().default(55914),
  LOG_LEVEL: z
    .enum(["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "NONE"])
    .default("INFO"),

  VAULT_ENCRYPTION_KEY: z
    .string()
    .min(16)
    .default("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"),
  MCP_AUTH_TOKEN: z.string().default("change-me-local-dev-token"),
  DEBUG_KEY: z.string().default("debug-key"),

  MCP_REFRESH_INTERVAL_MS: z.coerce.number().int().positive().default(5000),
  EXECUTION_TIMEOUT_MS: z.coerce.number().int().positive().default(15000),
  IDEMPOTENCY_TTL_SECONDS: z.coerce.number().int().positive().default(86400),
  CANARY_WINDOW_SIZE: z.coerce.number().int().positive().default(10),
  DRIFT_DEGRADED_THRESHOLD: z.coerce.number().min(0).max(100).default(50),

  PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: z.string().default(""),
});

export type EnvConfig = z.infer<typeof envSchema>;

export function parseEnv(source: NodeJS.ProcessEnv = process.env): EnvConfig {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    console.error("Invalid .env", z.treeifyError(parsed.error).properties);
    throw new Error("Invalid environment configuration");
  }
  return parsed.data;
}

export const ENV: EnvConfig = parseEnv(process.env);
