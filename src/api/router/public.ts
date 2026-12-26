import { serveStatic } from "@hono/node-server/serve-static";
import fs from "node:fs";
import { Hono } from "hono";
import path from "node:path";
import pkg from "../../../package.json" with { type: "json" };
import { ENV } from "../../utils/env.js";

const rootDir = process.cwd();
const publicDir = path.join(rootDir, "public");

function mdToHtml(md: string): string {
  return md
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>')
    .replace(/^### (.*$)/gim, "<h4>$1</h4>")
    .replace(/^## (.*$)/gim, "<h3>$1</h3>")
    .replace(/^# (.*$)/gim, "<h2>$1</h2>")
    .replace(/^\* (.*$)/gim, "<li>$1</li>")
    .replace(/^- (.*$)/gim, "<li>$1</li>")
    .replace(/\*\*(.*?)\*\*/g, "<b>$1</b>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}

function renderLandingPage(): string | null {
  const filePath = path.join(publicDir, "landing.html");
  if (!fs.existsSync(filePath)) return null;
  const changelogPath = path.join(rootDir, "CHANGELOG.md");
  const changelog = fs.existsSync(changelogPath)
    ? fs.readFileSync(changelogPath, "utf8")
    : "";

  return fs
    .readFileSync(filePath, "utf8")
    .replaceAll("{{VERSION}}", pkg.version)
    .replaceAll("{{DISPLAY_NAME}}", ENV.DISPLAY_NAME)
    .replaceAll("{{PORT}}", String(ENV.PORT))
    .replace("{{CHANGELOG}}", mdToHtml(changelog));
}

export function createPublicRouter(): Hono {
  const publicRouter = new Hono();

  publicRouter.get("/", (c) => {
    const html = renderLandingPage();
    return html ? c.html(html) : c.notFound();
  });

  publicRouter.get("/configure", (c) => {
    const html = renderLandingPage();
    return html ? c.html(html) : c.notFound();
  });

  publicRouter.use(
    "/*",
    serveStatic({
      root: "./public",
    }),
  );

  return publicRouter;
}
