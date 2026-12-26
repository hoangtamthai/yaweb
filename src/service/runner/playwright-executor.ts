import type { Browser, Locator, Page } from "playwright";
import type {
  PlaywrightExecutionPlan,
  PlaywrightLocator,
  VerifyRules,
} from "../../lib/manifest-schema.js";
import { launchChromium } from "../../utils/browser.js";
import { ENV } from "../../utils/env.js";
import { interpolateString, interpolateUrl } from "./template.js";
import {
  verifyRules,
  type VerificationSummary,
} from "./verifier.js";

export interface PlaywrightExecutionResult {
  ok: boolean;
  httpStatus?: number | undefined;
  finalUrl: string;
  extracted: Record<string, unknown>;
  snapshot: {
    title: string;
    url: string;
    headings: string[];
  };
  verification: VerificationSummary;
  error?: string | undefined;
}

function resolveLocator(page: Page, spec: PlaywrightLocator): Locator {
  switch (spec.strategy) {
    case "role":
      return page.getByRole(spec.role as never, {
        ...(spec.name !== undefined ? { name: spec.name } : {}),
        ...(spec.exact !== undefined ? { exact: spec.exact } : {}),
      });
    case "label":
      return page.getByLabel(spec.text, {
        ...(spec.exact !== undefined ? { exact: spec.exact } : {}),
      });
    case "placeholder":
      return page.getByPlaceholder(spec.text, {
        ...(spec.exact !== undefined ? { exact: spec.exact } : {}),
      });
    case "text":
      return page.getByText(spec.text, {
        ...(spec.exact !== undefined ? { exact: spec.exact } : {}),
      });
    case "testid":
      return page.getByTestId(spec.testId);
    case "css":
      return page.locator(spec.selector);
  }
}

export async function executePlaywrightPlan(
  plan: PlaywrightExecutionPlan,
  input: Record<string, unknown>,
  rules: VerifyRules,
  options?: {
    browser?: Browser | undefined;
    defaultTimeoutMs?: number | undefined;
  },
): Promise<PlaywrightExecutionResult> {
  const ownedBrowser = !options?.browser;
  const browser = options?.browser ?? (await launchChromium({ headless: true }));
  const defaultTimeout =
    plan.timeoutMs ?? options?.defaultTimeoutMs ?? ENV.EXECUTION_TIMEOUT_MS;
  const extracted: Record<string, unknown> = {};

  let httpStatus: number | undefined;
  let finalUrl = interpolateUrl(plan.url, input);
  let snapshot = { title: "", url: finalUrl, headings: [] as string[] };

  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(defaultTimeout);

    try {
      const response = await page.goto(finalUrl, {
        waitUntil: plan.waitUntil ?? "domcontentloaded",
        timeout: defaultTimeout,
      });
      httpStatus = response?.status();
      finalUrl = page.url();

      for (const step of plan.steps) {
        const timeout = ("timeoutMs" in step ? step.timeoutMs : undefined) ?? defaultTimeout;
        switch (step.action) {
          case "goto": {
            const target = interpolateUrl(step.url, input);
            const resp = await page.goto(target, {
              waitUntil: step.waitUntil ?? "domcontentloaded",
              timeout: defaultTimeout,
            });
            httpStatus = resp?.status() ?? httpStatus;
            break;
          }
          case "click": {
            await resolveLocator(page, step.locator).first().click({ timeout });
            break;
          }
          case "fill": {
            const val = interpolateString(step.value, input);
            await resolveLocator(page, step.locator).first().fill(val, { timeout });
            break;
          }
          case "select": {
            const val = interpolateString(step.value, input);
            await resolveLocator(page, step.locator)
              .first()
              .selectOption(val, { timeout });
            break;
          }
          case "press": {
            await resolveLocator(page, step.locator)
              .first()
              .press(step.key, { timeout });
            break;
          }
          case "wait_for": {
            const loc = step.locator
              ? resolveLocator(page, step.locator).first()
              : step.selector
                ? page.locator(step.selector).first()
                : page.locator("body");
            await loc.waitFor({
              state: step.state ?? "visible",
              timeout,
            });
            break;
          }
          case "extract_text": {
            const text = await resolveLocator(page, step.locator)
              .first()
              .textContent({ timeout });
            extracted[step.as] = text?.trim() ?? "";
            break;
          }
          case "extract_attribute": {
            const attr = await resolveLocator(page, step.locator)
              .first()
              .getAttribute(step.attribute, { timeout });
            extracted[step.as] = attr;
            break;
          }
        }
      }

      if (plan.steps.some((s) => s.action === "click" || s.action === "press" || s.action === "goto")) {
        await page.waitForLoadState("networkidle", { timeout: 1000 }).catch(() => {});
      }
      finalUrl = page.url();

      const pageSnap = await page
        .evaluate(() => ({
          title: document.title,
          url: window.location.href,
          headings: Array.from(document.querySelectorAll("h1, h2, h3"))
            .slice(0, 10)
            .map((el) => (el.textContent ?? "").trim())
            .filter(Boolean),
        }))
        .catch(() => ({ title: "", url: finalUrl, headings: [] }));
      snapshot = pageSnap;

      const verification = await verifyRules(rules, {
        httpStatus,
        jsonBody: extracted,
        finalUrl,
        checkDomSelector: async (selector, opts) => {
          const checkTimeout = opts?.timeoutMs ?? Math.min(defaultTimeout, 5000);
          try {
            const locator = page.locator(selector).first();
            await locator.waitFor({ state: "visible", timeout: checkTimeout });
            const textContent = (await locator.textContent())?.trim() ?? "";
            return { visible: true, textContent };
          } catch (err) {
            return {
              visible: false,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        },
      });

      return {
        ok: verification.verified,
        httpStatus,
        finalUrl,
        extracted,
        snapshot,
        verification,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const verification = await verifyRules(rules, {
        httpStatus,
        jsonBody: extracted,
        finalUrl,
        checkDomSelector: async () => ({
          visible: false,
          error: `Playwright step failed before verification: ${message}`,
        }),
      });
      return {
        ok: false,
        httpStatus,
        finalUrl,
        extracted,
        snapshot,
        verification,
        error: message,
      };
    } finally {
      await context.close();
    }
  } finally {
    if (ownedBrowser) {
      await browser.close();
    }
  }
}
