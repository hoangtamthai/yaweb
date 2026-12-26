import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type LaunchOptions } from "playwright";
import { ENV } from "./env.js";
import { Logger } from "./logger.js";

const logger = new Logger("BROWSE");

export function resolveChromiumExecutablePath(): string | undefined {
  const configured =
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
    ENV.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (configured && fs.existsSync(configured)) {
    return configured;
  }

  try {
    const defaultPath = chromium.executablePath();
    if (defaultPath && fs.existsSync(defaultPath)) {
      return defaultPath;
    }
  } catch {
    // Fall through to cached browser discovery
  }

  const cacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(os.homedir(), ".cache", "ms-playwright"),
  ].filter((p): p is string => Boolean(p));

  const candidateSubpaths = [
    ["chrome-linux64", "chrome"],
    ["chrome-linux-arm64", "chrome"],
    ["chrome-linux", "chrome"],
    ["chrome-headless-shell-linux64", "chrome-headless-shell"],
    ["chrome-headless-shell-linux-arm64", "chrome-headless-shell"],
    ["chrome-headless-shell-linux", "chrome-headless-shell"],
  ];

  for (const root of cacheRoots) {
    if (!fs.existsSync(root)) continue;
    const entries = fs
      .readdirSync(root)
      .filter((name) => name.startsWith("chromium-") || name.startsWith("chromium_headless_shell-"))
      .sort()
      .reverse();

    for (const dirName of entries) {
      const base = path.join(root, dirName);
      for (const segments of candidateSubpaths) {
        const candidate = path.join(base, ...segments);
        if (fs.existsSync(candidate)) {
          logger.debug(`Using cached Chromium binary: ${candidate}`);
          return candidate;
        }
      }
    }
  }

  return undefined;
}

export async function launchChromium(options: LaunchOptions = {}): Promise<Browser> {
  const executablePath = options.executablePath ?? resolveChromiumExecutablePath();
  const launchOptions: LaunchOptions = {
    headless: options.headless ?? true,
    ...options,
  };
  if (executablePath) {
    launchOptions.executablePath = executablePath;
  }
  return chromium.launch(launchOptions);
}
