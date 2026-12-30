#!/usr/bin/env node
/**
 * Build script for yaweb Flow Recorder (Chrome + Firefox MV3).
 * Zero external dependencies — copies shared source + icons, writes browser-specific
 * manifest.json, validates all referenced assets, and packages .zip (Chrome) & .xpi (Firefox).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createZipBytes } from "../src/lib/zip_writer.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EXT_ROOT = path.resolve(__dirname, "..");
const SRC_DIR = path.join(EXT_ROOT, "src");
const ICONS_DIR = path.join(EXT_ROOT, "icons");
const MANIFESTS_DIR = path.join(EXT_ROOT, "manifests");
const DIST_DIR = path.join(EXT_ROOT, "dist");

function copyRecursive(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function collectFiles(rootDir, relPrefix = "") {
  const results = [];
  for (const entry of fs.readdirSync(rootDir).sort()) {
    const abs = path.join(rootDir, entry);
    const rel = relPrefix ? `${relPrefix}/${entry}` : entry;
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) {
      results.push(...collectFiles(abs, rel));
    } else {
      results.push({ rel, abs });
    }
  }
  return results;
}

function validateTargetDir(target, targetDir, manifest) {
  const requiredFiles = [
    manifest.action?.default_popup,
    ...Object.values(manifest.icons || {}),
    ...Object.values(manifest.action?.default_icon || {}),
    ...(manifest.background?.service_worker ? [manifest.background.service_worker] : []),
    ...(manifest.background?.scripts || []),
    "content.js",
    "page_hook.js",
    "review.html",
    "review.js",
    "review.css",
  ].filter(Boolean);

  for (const rel of requiredFiles) {
    const full = path.join(targetDir, rel);
    if (!fs.existsSync(full)) {
      throw new Error(`[${target}] Missing required file referenced in manifest: ${rel}`);
    }
  }

  if (target === "chrome") {
    if (!manifest.background?.service_worker) {
      throw new Error("[chrome] Manifest must define background.service_worker");
    }
    if ((manifest.permissions || []).includes("webRequestBlocking")) {
      throw new Error("[chrome] Chrome MV3 must not request webRequestBlocking");
    }
  }

  if (target === "firefox") {
    if (!Array.isArray(manifest.background?.scripts) || manifest.background.scripts.length === 0) {
      throw new Error("[firefox] Manifest must define background.scripts");
    }
    if (!manifest.browser_specific_settings?.gecko?.id) {
      throw new Error("[firefox] Manifest must define browser_specific_settings.gecko.id");
    }
    if ((manifest.permissions || []).includes("debugger")) {
      throw new Error("[firefox] Firefox does not support chrome.debugger permission");
    }
  }
}

async function buildTarget(target) {
  const outDir = path.join(DIST_DIR, target);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  // Copy source files & icons
  copyRecursive(SRC_DIR, outDir);
  copyRecursive(ICONS_DIR, path.join(outDir, "icons"));

  // Write browser-specific manifest.json
  const manifestPath = path.join(MANIFESTS_DIR, `${target}.json`);
  const manifestRaw = fs.readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(manifestRaw);
  fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

  validateTargetDir(target, outDir, manifest);

  // Create distributable archive (.zip for Chrome, .xpi for Firefox)
  const files = collectFiles(outDir).map((f) => ({
    name: f.rel,
    data: new Uint8Array(fs.readFileSync(f.abs)),
  }));
  const archiveBytes = await createZipBytes(files);
  const archiveName =
    target === "firefox" ? "yaweb-recorder-firefox.xpi" : "yaweb-recorder-chrome.zip";
  const archivePath = path.join(DIST_DIR, archiveName);
  fs.writeFileSync(archivePath, archiveBytes);

  return {
    target,
    outDir,
    archivePath,
    fileCount: files.length,
    archiveSize: archiveBytes.byteLength,
  };
}

async function main() {
  fs.mkdirSync(DIST_DIR, { recursive: true });
  const results = [];
  for (const target of ["chrome", "firefox"]) {
    results.push(await buildTarget(target));
  }
  for (const r of results) {
    console.log(
      `[build] ${r.target.padEnd(7)} -> ${path.relative(EXT_ROOT, r.outDir)} (${r.fileCount} files) | ${path.relative(EXT_ROOT, r.archivePath)} (${r.archiveSize} bytes)`,
    );
  }
}

main().catch((err) => {
  console.error("[build] FAILED:", err);
  process.exit(1);
});
