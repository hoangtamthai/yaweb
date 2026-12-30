/**
 * Flow normalizer & trace bundle assembler for yaweb (OpenAgentWeb).
 *
 * Converts raw captured user interactions, multi-page DOM snapshots, verify markers,
 * and HAR entries into the exact artifact bundle expected by `yaweb compile`:
 *   - recording.har       (HAR 1.2)
 *   - accessibility.json  (yaweb DOM forms + interactiveElements + multi-page snapshots)
 *   - interactions.json   (coalesced user flow + yaweb Playwright browserSteps + verifyHints)
 *   - metadata.json       (site, startUrl, endUrl, stats, engine, redaction flags)
 */

import { buildHarDocument, isLikelyApiEntry, REDACTED_VALUE } from "./har_builder.js";
import { createZipBytes } from "./zip_writer.js";

export function sanitizeFilename(input) {
  return String(input || "recording")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 96) || "recording";
}

export function sanitizeActionName(raw) {
  const cleaned = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);
  if (!cleaned) return "";
  const prefixed = /^[a-z]/.test(cleaned) ? cleaned : `action_${cleaned}`;
  return prefixed.length < 2 ? `${prefixed}_action` : prefixed;
}

export function extractHostname(rawUrl) {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function locatorKey(loc) {
  if (!loc || typeof loc !== "object") return "";
  return `${loc.strategy || ""}:${loc.testId || loc.text || loc.selector || loc.name || ""}:${loc.role || ""}`;
}

/**
 * Coalesce consecutive typing/input events on the same field into a single `fill` step,
 * and drop redundant focus clicks right before typing into the same field.
 */
export function coalesceInteractions(rawInteractions = [], options = {}) {
  const redactSecrets = options.redactSecrets !== false;
  const excludedIds = options.excludedInteractionIds instanceof Set ? options.excludedInteractionIds : null;
  const out = [];

  for (const ev of rawInteractions) {
    if (!ev || !ev.action) continue;
    if (excludedIds && ev.id && excludedIds.has(ev.id)) continue;

    const item = {
      ...ev,
      value:
        ev.value != null
          ? redactSecrets && ev.isSensitive
            ? REDACTED_VALUE
            : String(ev.value)
          : undefined,
    };

    const prev = out.length > 0 ? out[out.length - 1] : null;

    // Coalesce consecutive fills on the same field
    if (
      item.action === "fill" &&
      prev &&
      prev.action === "fill" &&
      prev.pageUrl === item.pageUrl &&
      locatorKey(prev.locator) === locatorKey(item.locator)
    ) {
      prev.value = item.value;
      prev.timestamp = item.timestamp;
      prev.endedAt = item.timestamp;
      continue;
    }

    // Drop redundant click that immediately focused an input we're now filling
    if (
      item.action === "fill" &&
      prev &&
      prev.action === "click" &&
      prev.pageUrl === item.pageUrl &&
      locatorKey(prev.locator) === locatorKey(item.locator)
    ) {
      out.pop();
    }

    // Coalesce duplicate consecutive goto to identical URL
    if (item.action === "goto" && prev && prev.action === "goto" && prev.url === item.url) {
      continue;
    }

    out.push(item);
  }

  return out;
}

/**
 * Build yaweb-valid Playwright/browser execution_plan steps from coalesced interactions.
 * Matches `src/lib/manifest_schema.blood` (`validate_browser_plan_value`).
 */
export function buildBrowserSteps(interactions = [], startUrl = "") {
  const steps = [];
  const usedParamNames = new Set();

  for (const ev of interactions) {
    if (ev.action === "goto" && ev.url) {
      // Skip initial goto if it matches plan.url
      if (steps.length === 0 && ev.url === startUrl) continue;
      steps.push({ action: "goto", url: ev.url });
      continue;
    }

    if (ev.action === "fill" && ev.locator) {
      const baseParam = sanitizeActionName(ev.fieldName || ev.label || ev.placeholder || "input");
      let paramKey = baseParam || "input";
      let n = 2;
      while (usedParamNames.has(paramKey)) {
        paramKey = `${baseParam}_${n++}`;
      }
      usedParamNames.add(paramKey);
      steps.push({
        action: "fill",
        locator: ev.locator,
        value: `{{${paramKey}}}`,
        sampleValue: ev.value ?? "",
        paramName: paramKey,
        fieldType: ev.inputType || "text",
        label: ev.label || null,
        required: Boolean(ev.required),
      });
      continue;
    }

    if (ev.action === "select" && ev.locator) {
      const baseParam = sanitizeActionName(ev.fieldName || ev.label || "option");
      let paramKey = baseParam || "option";
      let n = 2;
      while (usedParamNames.has(paramKey)) {
        paramKey = `${baseParam}_${n++}`;
      }
      usedParamNames.add(paramKey);
      steps.push({
        action: "select",
        locator: ev.locator,
        value: `{{${paramKey}}}`,
        sampleValue: ev.value ?? "",
        paramName: paramKey,
        fieldType: "select",
        label: ev.label || null,
        required: Boolean(ev.required),
      });
      continue;
    }

    if (ev.action === "click" && ev.locator) {
      steps.push({
        action: "click",
        locator: ev.locator,
      });
      continue;
    }

    if (ev.action === "press" && ev.locator && ev.key) {
      steps.push({
        action: "press",
        locator: ev.locator,
        key: ev.key,
      });
      continue;
    }

    if (ev.action === "wait_for" && (ev.locator || ev.selector)) {
      const step = { action: "wait_for" };
      if (ev.locator) step.locator = ev.locator;
      else step.selector = ev.selector;
      steps.push(step);
    }
  }

  return steps;
}

/**
 * Merge multi-page DOM snapshots into the exact top-level `accessibility.json` schema
 * expected by `yaweb/src/service/indexer/compiler.blood`, while preserving `pages[]`.
 * Any form submitted or interacted with by the user is prioritized to `forms[0]`.
 */
export function buildAccessibilitySnapshot(session, coalescedInteractions = [], options = {}) {
  const redactSecrets = options.redactSecrets !== false;
  const pages = Array.isArray(session?.pages) ? session.pages : [];
  const lastPage = pages.length > 0 ? pages[pages.length - 1] : null;
  const firstPage = pages.length > 0 ? pages[0] : null;

  const interactedFormKeys = new Set();
  const filledValuesByField = new Map();
  for (const ev of coalescedInteractions) {
    if (ev.formKey) interactedFormKeys.add(ev.formKey);
    if ((ev.action === "fill" || ev.action === "select") && ev.fieldName && ev.value != null) {
      filledValuesByField.set(ev.fieldName, ev.value);
    }
  }

  const seenForms = new Set();
  const prioritizedForms = [];
  const otherForms = [];

  for (const page of pages) {
    const pageForms = Array.isArray(page.forms) ? page.forms : [];
    for (const form of pageForms) {
      const fKey = `${page.url || ""}|${form.id || ""}|${form.method || "GET"}|${form.action || ""}`;
      if (seenForms.has(fKey)) continue;
      seenForms.add(fKey);

      const cleanedFields = (Array.isArray(form.fields) ? form.fields : []).map((field) => {
        const isPass = String(field.type || "").toLowerCase() === "password";
        let val = filledValuesByField.has(field.name) ? filledValuesByField.get(field.name) : field.value || "";
        if (redactSecrets && isPass && val) {
          val = REDACTED_VALUE;
        }
        return {
          ...field,
          value: val,
        };
      });

      const normalizedForm = {
        ...form,
        pageUrl: page.url || session?.startUrl || "",
        fields: cleanedFields,
      };

      const touched =
        interactedFormKeys.has(form.formKey || "") ||
        cleanedFields.some((f) => filledValuesByField.has(f.name));

      if (touched) {
        prioritizedForms.push(normalizedForm);
      } else {
        otherForms.push(normalizedForm);
      }
    }
  }

  // Merge interactive elements across pages (cap at 150)
  const seenElements = new Set();
  const interactiveElements = [];
  for (const page of pages) {
    const elems = Array.isArray(page.interactiveElements) ? page.interactiveElements : [];
    for (const el of elems) {
      const key = `${el.tag || ""}|${el.role || ""}|${el.name || ""}|${el.testId || ""}|${el.href || ""}`;
      if (seenElements.has(key)) continue;
      seenElements.add(key);
      interactiveElements.push(el);
      if (interactiveElements.length >= 150) break;
    }
    if (interactiveElements.length >= 150) break;
  }

  return {
    url: firstPage?.url || session?.startUrl || "",
    endUrl: lastPage?.url || session?.endUrl || session?.startUrl || "",
    title: lastPage?.title || firstPage?.title || session?.startTitle || "",
    capturedAt: lastPage?.capturedAt || session?.endedAt || new Date().toISOString(),
    forms: [...prioritizedForms, ...otherForms],
    interactiveElements,
    pages: pages.map((p) => ({
      url: p.url || "",
      title: p.title || "",
      capturedAt: p.capturedAt || "",
      headings: Array.isArray(p.headings) ? p.headings : [],
      formsCount: Array.isArray(p.forms) ? p.forms.length : 0,
      interactiveCount: Array.isArray(p.interactiveElements) ? p.interactiveElements.length : 0,
    })),
  };
}

/**
 * Assemble all four trace artifacts (HAR, accessibility, interactions, metadata)
 * plus suggested filenames and summary stats.
 */
export function buildTraceBundle(session, options = {}) {
  const redactSecrets = options.redactSecrets !== false;
  const excludeStaticAssets = options.excludeStaticAssets !== false;

  const site =
    (options.site || session?.site || extractHostname(session?.startUrl || "") || "recorded.site")
      .trim()
      .toLowerCase();
  const actionName = sanitizeActionName(options.actionName || session?.actionName || "");

  const har = buildHarDocument(session, {
    ...options,
    redactSecrets,
    excludeStaticAssets,
  });

  const coalesced = coalesceInteractions(session?.interactions || [], options);
  const startUrl = session?.startUrl || har.log.pages[0]?._url || "";
  const endUrl = session?.endUrl || session?.pages?.[session.pages.length - 1]?.url || startUrl;
  const browserSteps = buildBrowserSteps(coalesced, startUrl);
  const accessibility = buildAccessibilitySnapshot(session, coalesced, { redactSecrets });

  const verifyHints = [];
  const rawVerify = Array.isArray(session?.verifyHints) ? session.verifyHints : [];
  for (const vh of rawVerify) {
    if (vh && vh.kind === "dom_selector_visible" && vh.selector) {
      verifyHints.push({
        kind: "dom_selector_visible",
        selector: vh.selector,
        description: vh.description || "",
        sampleText: vh.sampleText || "",
        pageUrl: vh.pageUrl || endUrl,
      });
    } else if (vh && vh.kind === "url_matches" && vh.pattern) {
      verifyHints.push({
        kind: "url_matches",
        pattern: vh.pattern,
      });
    }
  }

  const interactions = {
    schemaVersion: "1.0",
    site,
    actionName: actionName || null,
    startUrl,
    endUrl,
    recordedAt: session?.startedAt || new Date().toISOString(),
    endedAt: session?.endedAt || new Date().toISOString(),
    steps: coalesced,
    browserPlan: {
      kind: "playwright",
      url: startUrl,
      steps: browserSteps,
      timeoutMs: 15000,
    },
    verifyHints,
  };

  const apiEntries = har.log.entries.filter((e) => e._yaweb?.isApi || isLikelyApiEntry(e)).length;
  const visitedUrls = Array.from(
    new Set([
      ...(startUrl ? [startUrl] : []),
      ...(Array.isArray(session?.pages) ? session.pages.map((p) => p.url).filter(Boolean) : []),
      ...(endUrl ? [endUrl] : []),
    ]),
  );

  const startedMs = session?.startedAt ? Date.parse(session.startedAt) : Date.now();
  const endedMs = session?.endedAt ? Date.parse(session.endedAt) : Date.now();
  const durationMs = Math.max(0, Number.isFinite(endedMs - startedMs) ? endedMs - startedMs : 0);

  const metadata = {
    schemaVersion: "1.0",
    site,
    actionName: actionName || undefined,
    startUrl,
    endUrl,
    recordedAt: session?.startedAt || new Date().toISOString(),
    endedAt: session?.endedAt || new Date().toISOString(),
    durationMs,
    engine: "yaweb-extension",
    browser: session?.browser || "chrome",
    captureMode: session?.captureMode || "hybrid",
    extensionVersion: session?.extensionVersion || "0.1.0",
    redactedSecrets: redactSecrets,
    excludedStaticAssets: excludeStaticAssets,
    visitedUrls,
    stats: {
      harEntries: har.log.entries.length,
      apiEntries,
      interactions: coalesced.length,
      browserSteps: browserSteps.length,
      pages: accessibility.pages.length,
      forms: accessibility.forms.length,
      verifyHints: verifyHints.length,
    },
  };

  const stamp = sanitizeFilename((session?.startedAt || new Date().toISOString()).replace(/:/g, "_"));
  const baseName = `${sanitizeFilename(site)}-${stamp}`;

  return {
    har,
    accessibility,
    interactions,
    metadata,
    filenames: {
      baseName,
      traceZip: `${baseName}.trace.zip`,
      har: `${baseName}.har`,
      accessibility: `${baseName}.accessibility.json`,
      interactions: `${baseName}.interactions.json`,
      metadata: `${baseName}.metadata.json`,
    },
    stats: metadata.stats,
  };
}

/**
 * Create a `.trace.zip` binary Uint8Array containing all four artifacts.
 */
export async function buildTraceZip(session, options = {}) {
  const bundle = buildTraceBundle(session, options);
  const pretty = Boolean(options.prettyJson);
  const stringify = (obj) => (pretty ? JSON.stringify(obj, null, 2) : JSON.stringify(obj));

  const zipBytes = await createZipBytes([
    { name: "recording.har", data: stringify(bundle.har) },
    { name: "accessibility.json", data: stringify(bundle.accessibility) },
    { name: "interactions.json", data: stringify(bundle.interactions) },
    { name: "metadata.json", data: stringify(bundle.metadata) },
  ]);

  return {
    zipBytes,
    bundle,
    filename: bundle.filenames.traceZip,
  };
}
