import { isDeepStrictEqual } from "node:util";
import type { VerifyRule, VerifyRules } from "../../lib/manifest-schema.js";
import { resolveJsonPath } from "./template.js";

export interface DomVisibilityCheckResult {
  visible: boolean;
  textContent?: string | undefined;
  error?: string | undefined;
}

export type DomVisibilityChecker = (
  selector: string,
  options?: { timeoutMs?: number | undefined; textContains?: string | undefined },
) => Promise<DomVisibilityCheckResult>;

export interface VerificationContext {
  httpStatus?: number | undefined;
  jsonBody?: unknown;
  finalUrl?: string | undefined;
  checkDomSelector?: DomVisibilityChecker | undefined;
}

export interface RuleVerificationOutcome {
  rule: VerifyRule;
  passed: boolean;
  expected: unknown;
  actual: unknown;
  reason?: string | undefined;
}

export interface VerificationSummary {
  verified: boolean;
  results: RuleVerificationOutcome[];
  failureSummary: string | null;
}

export async function verifyRules(
  rules: VerifyRules,
  context: VerificationContext,
): Promise<VerificationSummary> {
  const results: RuleVerificationOutcome[] = [];

  for (const rule of rules) {
    switch (rule.kind) {
      case "http_status": {
        const expectedList = Array.isArray(rule.expected)
          ? rule.expected
          : [rule.expected];
        const passed =
          context.httpStatus !== undefined &&
          expectedList.includes(context.httpStatus);
        results.push({
          rule,
          passed,
          expected: rule.expected,
          actual: context.httpStatus ?? null,
          ...(passed
            ? {}
            : {
                reason: `Expected HTTP status ${JSON.stringify(rule.expected)}, got ${context.httpStatus ?? "none"}`,
              }),
        });
        break;
      }

      case "json_path_equals": {
        const resolved = resolveJsonPath(context.jsonBody, rule.path);
        const passed =
          resolved.found && isDeepStrictEqual(resolved.value, rule.expected);
        results.push({
          rule,
          passed,
          expected: rule.expected,
          actual: resolved.found ? resolved.value : "<missing>",
          ...(passed
            ? {}
            : {
                reason: resolved.found
                  ? `JSON path ${rule.path} expected ${JSON.stringify(rule.expected)}, got ${JSON.stringify(resolved.value)}`
                  : `JSON path ${rule.path} not found in response`,
              }),
        });
        break;
      }

      case "url_matches": {
        const regex = new RegExp(rule.pattern);
        const url = context.finalUrl ?? "";
        const passed = regex.test(url);
        results.push({
          rule,
          passed,
          expected: rule.pattern,
          actual: url,
          ...(passed
            ? {}
            : {
                reason: `Final URL "${url}" did not match /${rule.pattern}/`,
              }),
        });
        break;
      }

      case "dom_selector_visible": {
        if (!context.checkDomSelector) {
          results.push({
            rule,
            passed: false,
            expected: {
              selector: rule.selector,
              ...(rule.textContains ? { textContains: rule.textContains } : {}),
            },
            actual: null,
            reason:
              "DOM selector check requires browser execution context (Playwright)",
          });
          break;
        }
        const domRes = await context.checkDomSelector(rule.selector, {
          timeoutMs: rule.timeoutMs,
          textContains: rule.textContains,
        });
        const textMatches =
          !rule.textContains ||
          (domRes.textContent ?? "").includes(rule.textContains);
        const passed = domRes.visible && textMatches;
        results.push({
          rule,
          passed,
          expected: {
            selector: rule.selector,
            visible: true,
            ...(rule.textContains ? { textContains: rule.textContains } : {}),
          },
          actual: {
            visible: domRes.visible,
            ...(domRes.textContent !== undefined
              ? { textContent: domRes.textContent }
              : {}),
          },
          ...(passed
            ? {}
            : {
                reason:
                  domRes.error ??
                  (!domRes.visible
                    ? `Selector "${rule.selector}" was not visible`
                    : `Selector "${rule.selector}" text "${domRes.textContent ?? ""}" did not include "${rule.textContains}"`),
              }),
        });
        break;
      }
    }
  }

  const failed = results.filter((r) => !r.passed);
  return {
    verified: failed.length === 0,
    results,
    failureSummary:
      failed.length > 0
        ? failed.map((f) => f.reason ?? `${f.rule.kind} failed`).join("; ")
        : null,
  };
}
