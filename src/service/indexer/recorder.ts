import AdmZip from "adm-zip";
import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { launchChromium } from "../../utils/browser.js";
import { IndexerError } from "../../utils/error.js";
import { Logger } from "../../utils/logger.js";

const logger = new Logger("RECORD");

export interface CapturedFormField {
  name: string;
  type: string;
  label: string | null;
  placeholder: string | null;
  required: boolean;
  value: string;
  selector: string;
  testId: string | null;
  options?: string[];
}

export interface CapturedForm {
  id: string | null;
  action: string;
  method: string;
  submitText: string | null;
  submitSelector: string | null;
  fields: CapturedFormField[];
}

export interface AccessibilitySnapshot {
  url: string;
  title: string;
  capturedAt: string;
  ariaSnapshot: string;
  forms: CapturedForm[];
  interactiveElements: Array<{
    tag: string;
    role: string | null;
    name: string;
    testId: string | null;
    href: string | null;
  }>;
}

export interface RecordMetadata {
  site: string;
  startUrl: string;
  recordedAt: string;
  harFile: string;
  accessibilityFile: string;
}

export interface RecordSessionOptions {
  url: string;
  site?: string | undefined;
  outDir?: string | undefined;
  headless?: boolean | undefined;
  durationMs?: number | undefined;
  onPage?: ((page: Page) => Promise<void>) | undefined;
}

export interface RecordSessionResult {
  site: string;
  url: string;
  traceZipPath: string;
  harPath: string;
  accessibilityPath: string;
  formsCaptured: number;
}

function sanitizeFilename(input: string): string {
  return input.replace(/[^a-zA-Z0-9._-]/g, "_");
}

async function captureAccessibilitySnapshot(
  page: Page,
): Promise<AccessibilitySnapshot> {
  let ariaSnapshot = "";
  try {
    ariaSnapshot = await page.locator("body").ariaSnapshot();
  } catch {
    ariaSnapshot = "";
  }

  const domData = await page.evaluate(() => {
    const forms: CapturedForm[] = Array.from(document.querySelectorAll("form")).map(
      (form, formIdx) => {
        const fields: CapturedFormField[] = [];
        const controls = form.querySelectorAll("input, select, textarea");
        controls.forEach((el) => {
          const htmlEl = el as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
          const type =
            el.tagName.toLowerCase() === "select"
              ? "select"
              : el.tagName.toLowerCase() === "textarea"
                ? "textarea"
                : (htmlEl as HTMLInputElement).type || "text";
          if (type === "submit" || type === "button" || type === "reset") {
            return;
          }

          const name = htmlEl.name || htmlEl.id || "";
          if (!name) return;

          let labelText: string | null = null;
          if (htmlEl.id) {
            const label = document.querySelector(`label[for="${CSS.escape(htmlEl.id)}"]`);
            if (label?.textContent) {
              labelText = label.textContent.trim();
            }
          }
          if (!labelText) {
            const parentLabel = el.closest("label");
            if (parentLabel?.textContent) {
              labelText = parentLabel.textContent.trim();
            }
          }
          if (!labelText) {
            labelText = el.getAttribute("aria-label");
          }

          const testId = el.getAttribute("data-testid");
          const selector = testId
            ? `[data-testid="${testId}"]`
            : htmlEl.id
              ? `#${htmlEl.id}`
              : `${el.tagName.toLowerCase()}[name="${name}"]`;

          const field: CapturedFormField = {
            name,
            type,
            label: labelText,
            placeholder: el.getAttribute("placeholder"),
            required: el.hasAttribute("required"),
            value: htmlEl.value ?? "",
            selector,
            testId,
          };

          if (el.tagName.toLowerCase() === "select") {
            field.options = Array.from((el as HTMLSelectElement).options)
              .map((o) => o.value)
              .filter(Boolean);
          }

          fields.push(field);
        });

        const submitBtn = form.querySelector(
          'button[type="submit"], input[type="submit"], button:not([type])',
        );
        const submitTestId = submitBtn?.getAttribute("data-testid");
        const submitSelector = submitBtn
          ? submitTestId
            ? `[data-testid="${submitTestId}"]`
            : submitBtn.id
              ? `#${submitBtn.id}`
              : form.id
                ? `#${form.id} button[type="submit"], #${form.id} button`
                : `form:nth-of-type(${formIdx + 1}) button`
          : null;

        return {
          id: form.id || null,
          action: form.getAttribute("action") || window.location.pathname,
          method: (form.getAttribute("method") || "GET").toUpperCase(),
          submitText:
            submitBtn?.textContent?.trim() ||
            submitBtn?.getAttribute("value") ||
            null,
          submitSelector,
          fields,
        };
      },
    );

    const interactiveElements = Array.from(
      document.querySelectorAll("button, a[href], [role='button']"),
    )
      .slice(0, 100)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute("role"),
        name:
          (el.getAttribute("aria-label") || el.textContent || "")
            .trim()
            .slice(0, 120),
        testId: el.getAttribute("data-testid"),
        href: el.getAttribute("href"),
      }))
      .filter((item) => item.name.length > 0 || item.testId !== null);

    return {
      url: window.location.href,
      title: document.title,
      forms,
      interactiveElements,
    };
  });

  return {
    url: domData.url,
    title: domData.title,
    capturedAt: new Date().toISOString(),
    ariaSnapshot,
    forms: domData.forms,
    interactiveElements: domData.interactiveElements,
  };
}

export async function recordSession(
  options: RecordSessionOptions,
): Promise<RecordSessionResult> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(options.url);
  } catch {
    throw new IndexerError(`Invalid URL for recording: ${options.url}`);
  }

  const site = (options.site ?? parsedUrl.hostname).trim().toLowerCase();
  const outDir = path.resolve(options.outDir ?? "./recordings");
  fs.mkdirSync(outDir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const baseName = `${sanitizeFilename(site)}-${stamp}`;
  const harPath = path.join(outDir, `${baseName}.har`);
  const accessibilityPath = path.join(outDir, `${baseName}.accessibility.json`);
  const traceZipPath = path.join(outDir, `${baseName}.trace.zip`);

  const headless = options.headless ?? true;
  const durationMs = options.durationMs ?? (headless ? 800 : 15000);

  logger.log(`Launching Chromium (headless=${headless}) for ${options.url}`);
  const browser = await launchChromium({ headless });

  let snapshot: AccessibilitySnapshot = {
    url: options.url,
    title: "",
    capturedAt: new Date().toISOString(),
    ariaSnapshot: "",
    forms: [],
    interactiveElements: [],
  };

  try {
    const context = await browser.newContext({
      recordHar: {
        path: harPath,
        mode: "full",
        content: "embed",
      },
    });

    await context.tracing.start({
      screenshots: true,
      snapshots: true,
      sources: false,
    });

    const page = await context.newPage();
    await page.goto(options.url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});

    // Capture initial snapshot before any scripted interaction navigates away
    snapshot = await captureAccessibilitySnapshot(page);

    if (options.onPage) {
      await options.onPage(page);
      await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
      const postSnapshot = await captureAccessibilitySnapshot(page);
      // Merge forms discovered across initial and post-interaction views
      const seenFormKeys = new Set(
        snapshot.forms.map((f) => `${f.method}:${f.action}:${f.id ?? ""}`),
      );
      for (const form of postSnapshot.forms) {
        const key = `${form.method}:${form.action}:${form.id ?? ""}`;
        if (!seenFormKeys.has(key)) {
          snapshot.forms.push(form);
          seenFormKeys.add(key);
        }
      }
      if (postSnapshot.ariaSnapshot) {
        snapshot.ariaSnapshot = postSnapshot.ariaSnapshot;
      }
      snapshot.url = postSnapshot.url;
      snapshot.title = postSnapshot.title || snapshot.title;
    } else if (durationMs > 0) {
      if (!headless) {
        await Promise.race([
          page.waitForEvent("close").catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, durationMs)),
        ]);
      } else {
        await new Promise((resolve) => setTimeout(resolve, durationMs));
      }
    }

    await context.tracing.stop({ path: traceZipPath });
    await context.close();
  } finally {
    await browser.close();
  }

  fs.writeFileSync(accessibilityPath, JSON.stringify(snapshot, null, 2), "utf8");

  const metadata: RecordMetadata = {
    site,
    startUrl: options.url,
    recordedAt: new Date().toISOString(),
    harFile: "recording.har",
    accessibilityFile: "accessibility.json",
  };

  // Bundle HAR + accessibility snapshot + metadata into the trace.zip archive
  const zip = fs.existsSync(traceZipPath) ? new AdmZip(traceZipPath) : new AdmZip();
  if (fs.existsSync(harPath)) {
    zip.addFile("recording.har", fs.readFileSync(harPath));
  }
  zip.addFile(
    "accessibility.json",
    Buffer.from(JSON.stringify(snapshot, null, 2), "utf8"),
  );
  zip.addFile(
    "metadata.json",
    Buffer.from(JSON.stringify(metadata, null, 2), "utf8"),
  );
  zip.writeZip(traceZipPath);

  logger.log(
    `Saved trace archive: ${traceZipPath} (forms=${snapshot.forms.length})`,
  );

  return {
    site,
    url: options.url,
    traceZipPath,
    harPath,
    accessibilityPath,
    formsCaptured: snapshot.forms.length,
  };
}
