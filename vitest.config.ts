import { defineConfig } from "vitest/config";
import * as dotenv from "dotenv";

dotenv.config({ quiet: true });

const sharedTestConfig = {
  environment: "node" as const,
  globals: true,
  testTimeout: 30000,
};

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          ...sharedTestConfig,
          name: "schema",
          include: ["./src/lib/**/*.test.ts"],
        },
      },
      {
        test: {
          ...sharedTestConfig,
          name: "db",
          include: ["./src/db/**/*.test.ts"],
        },
      },
      {
        test: {
          ...sharedTestConfig,
          name: "indexer",
          include: ["./src/service/indexer/**/*.test.ts"],
        },
      },
      {
        test: {
          ...sharedTestConfig,
          name: "runner",
          include: ["./src/service/runner/**/*.test.ts"],
        },
      },
      {
        test: {
          ...sharedTestConfig,
          name: "mcp",
          include: ["./src/service/mcp/**/*.test.ts"],
        },
      },
      {
        test: {
          ...sharedTestConfig,
          name: "api",
          include: ["./src/api/**/*.test.ts"],
        },
      },
      {
        test: {
          ...sharedTestConfig,
          name: "canary",
          include: ["./src/service/canary/**/*.test.ts"],
        },
      },
    ],
    ...sharedTestConfig,
    env: process.env,
  },
});
