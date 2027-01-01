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

import { buildHarDocument, hostMatchesSite, isLikelyApiEntry, REDACTED_VALUE } from "./har_builder.js";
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

/**
 * Discover all distinct visited sites across a session's pages, interactions, and requests,
 * preserving first-seen order and per-site activity counts.
 */
export function extractCapturedSites(session) {
  const bySite = new Map();
  const ensure = (rawDomain) => {
    const d = String(rawDomain || "").trim().toLowerCase();
    if (!d) return null;
    if (!bySite.has(d)) {
      bySite.set(d, {
        site: d,
        requests: 0,
        apiRequests: 0,
        interactions: 0,
        pages: 0,
        forms: 0,
        verifyHints: 0,
        firstUrl: "",
      });
    }
    return bySite.get(d);
  };

  if (session?.site) {
    const entry = ensure(session.site);
    if (entry && !entry.firstUrl && session.startUrl) entry.firstUrl = session.startUrl;
  }

  for (const p of Array.isArray(session?.pages) ? session.pages : []) {
    const host = String(p.site || extractHostname(p.url || "")).toLowerCase();
    const entry = ensure(host);
    if (!entry) continue;
    entry.pages += 1;
    entry.forms += Array.isArray(p.forms) ? p.forms.length : 0;
    if (!entry.firstUrl && p.url) entry.firstUrl = p.url;
  }

  for (const ev of Array.isArray(session?.interactions) ? session.interactions : []) {
    const host = String(ev.site || extractHostname(ev.pageUrl || ev.url || "")).toLowerCase();
    const entry = ensure(host);
    if (!entry) continue;
    entry.interactions += 1;
    if (!entry.firstUrl && (ev.pageUrl || ev.url)) entry.firstUrl = ev.pageUrl || ev.url;
  }

  for (const vh of Array.isArray(session?.verifyHints) ? session.verifyHints : []) {
    const host = String(vh.site || extractHostname(vh.pageUrl || "")).toLowerCase();
    const entry = ensure(host);
    if (entry) entry.verifyHints += 1;
  }

  // Attribute requests to an already-known visited site if hostMatchesSite matches (e.g. api.example.com -> www.example.com),
  // otherwise record the page/request site directly.
  const knownSites = Array.from(bySite.keys());
  for (const req of Array.isArray(session?.requests) ? session.requests : []) {
    const pageSite = String(req.site || extractHostname(req.pageUrl || "")).toLowerCase();
    const reqHost = extractHostname(req.url || "");
    let bucketKey = pageSite && bySite.has(pageSite) ? pageSite : "";
    if (!bucketKey && reqHost) {
      bucketKey = knownSites.find((s) => hostMatchesSite(reqHost, s)) || pageSite || reqHost;
    }
    const entry = ensure(bucketKey);
    if (!entry) continue;
    entry.requests += 1;
    if (isLikelyApiEntry(req)) entry.apiRequests += 1;
    if (!entry.firstUrl && (req.pageUrl || req.url)) entry.firstUrl = req.pageUrl || req.url;
  }

  return Array.from(bySite.values());
}

/**
 * Create a scoped view of a session containing only pages, interactions, requests,
 * and verify hints belonging to `targetSite`.
 */
export function filterSessionBySite(session, targetSite) {
  const site = String(targetSite || "").trim().toLowerCase();
  if (!session || !site) return session;

  const matchesUrlOrSite = (explicitSite, url) => {
    const s = String(explicitSite || "").toLowerCase();
    const h = extractHostname(url || "");
    return (s && hostMatchesSite(s, site)) || (h && hostMatchesSite(h, site));
  };

  const pages = (Array.isArray(session.pages) ? session.pages : []).filter((p) =>
    matchesUrlOrSite(p.site, p.url),
  );
  const interactions = (Array.isArray(session.interactions) ? session.interactions : []).filter((ev) =>
    matchesUrlOrSite(ev.site, ev.pageUrl || ev.url),
  );
  const requests = (Array.isArray(session.requests) ? session.requests : []).filter((r) =>
    matchesUrlOrSite(r.site, r.pageUrl) || matchesUrlOrSite("", r.url),
  );
  const verifyHints = (Array.isArray(session.verifyHints) ? session.verifyHints : []).filter((vh) =>
    matchesUrlOrSite(vh.site, vh.pageUrl),
  );

  const startUrl =
    pages[0]?.url ||
    interactions.find((e) => e.pageUrl || e.url)?.pageUrl ||
    interactions.find((e) => e.url)?.url ||
    requests[0]?.pageUrl ||
    requests[0]?.url ||
    session.startUrl ||
    "";
  const endUrl = pages[pages.length - 1]?.url || startUrl;

  return {
    ...session,
    site,
    startUrl,
    endUrl,
    pages,
    interactions,
    requests,
    verifyHints,
  };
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
 * Supports optional `options.filterSite` to scope a multi-site session to a single domain.
 */
export function buildTraceBundle(session, options = {}) {
  const redactSecrets = options.redactSecrets !== false;
  const excludeStaticAssets = options.excludeStaticAssets !== false;
  const filterSite = String(options.filterSite || "").trim().toLowerCase();
  const workingSession = filterSite ? filterSessionBySite(session, filterSite) : session;

  const capturedSites = extractCapturedSites(workingSession);
  const site = (
    filterSite ||
    options.site ||
    workingSession?.site ||
    capturedSites[0]?.site ||
    extractHostname(workingSession?.startUrl || "") ||
    "recorded.site"
  )
    .trim()
    .toLowerCase();
  const actionName = sanitizeActionName(options.actionName || workingSession?.actionName || "");

  const har = buildHarDocument(workingSession, {
    ...options,
    filterSite,
    redactSecrets,
    excludeStaticAssets,
  });

  const coalesced = coalesceInteractions(workingSession?.interactions || [], options);
  const startUrl = workingSession?.startUrl || har.log.pages[0]?._url || "";
  const endUrl =
    workingSession?.endUrl ||
    workingSession?.pages?.[workingSession.pages.length - 1]?.url ||
    startUrl;
  const browserSteps = buildBrowserSteps(coalesced, startUrl);
  const accessibility = buildAccessibilitySnapshot(workingSession, coalesced, { redactSecrets });

  const verifyHints = [];
  const rawVerify = Array.isArray(workingSession?.verifyHints) ? workingSession.verifyHints : [];
  for (const vh of rawVerify) {
    if (vh && vh.kind === "dom_selector_visible" && vh.selector) {
      verifyHints.push({
        kind: "dom_selector_visible",
        selector: vh.selector,
        description: vh.description || "",
        sampleText: vh.sampleText || "",
        pageUrl: vh.pageUrl || endUrl,
        site: vh.site || extractHostname(vh.pageUrl || endUrl),
      });
    } else if (vh && vh.kind === "url_matches" && vh.pattern) {
      verifyHints.push({
        kind: "url_matches",
        pattern: vh.pattern,
        site: vh.site || site,
      });
    }
  }

  const isMultiSiteBundle = !filterSite && (Boolean(workingSession?.multiSite) || capturedSites.length > 1);
  const siteList = capturedSites.map((s) => s.site);

  const interactions = {
    schemaVersion: "1.0",
    site,
    sites: siteList.length > 0 ? siteList : [site],
    multiSite: isMultiSiteBundle,
    actionName: actionName || null,
    startUrl,
    endUrl,
    recordedAt: workingSession?.startedAt || new Date().toISOString(),
    endedAt: workingSession?.endedAt || new Date().toISOString(),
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
      ...(Array.isArray(workingSession?.pages) ? workingSession.pages.map((p) => p.url).filter(Boolean) : []),
      ...(endUrl ? [endUrl] : []),
    ]),
  );

  const startedMs = workingSession?.startedAt ? Date.parse(workingSession.startedAt) : Date.now();
  const endedMs = workingSession?.endedAt ? Date.parse(workingSession.endedAt) : Date.now();
  const durationMs = Math.max(0, Number.isFinite(endedMs - startedMs) ? endedMs - startedMs : 0);

  const metadata = {
    schemaVersion: "1.0",
    site,
    sites: siteList.length > 0 ? siteList : [site],
    multiSite: isMultiSiteBundle,
    actionName: actionName || undefined,
    startUrl,
    endUrl,
    recordedAt: workingSession?.startedAt || new Date().toISOString(),
    endedAt: workingSession?.endedAt || new Date().toISOString(),
    durationMs,
    engine: "yaweb-extension",
    browser: workingSession?.browser || "chrome",
    captureMode: workingSession?.captureMode || "hybrid",
    extensionVersion: workingSession?.extensionVersion || "0.1.0",
    redactedSecrets: redactSecrets,
    excludedStaticAssets: excludeStaticAssets,
    visitedUrls,
    siteBreakdown: capturedSites,
    stats: {
      harEntries: har.log.entries.length,
      apiEntries,
      interactions: coalesced.length,
      browserSteps: browserSteps.length,
      pages: accessibility.pages.length,
      forms: accessibility.forms.length,
      verifyHints: verifyHints.length,
      sites: Math.max(1, siteList.length),
    },
  };

  const stamp = sanitizeFilename((workingSession?.startedAt || new Date().toISOString()).replace(/:/g, "_"));
  const namePrefix = isMultiSiteBundle && siteList.length > 1 ? `multi-site-${siteList.length}sites` : sanitizeFilename(site);
  const baseName = `${namePrefix}-${stamp}`;

  return {
    har,
    accessibility,
    interactions,
    metadata,
    sites: capturedSites,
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
 * Create a `.trace.zip` binary Uint8Array containing all four top-level artifacts.
 * When a multi-site session spans >1 distinct site (and isn't scoped to a single `filterSite`),
 * also includes per-site sub-bundles under `sites/<domain>/{recording.har,accessibility.json,interactions.json,metadata.json}`.
 */
export async function buildTraceZip(session, options = {}) {
  const bundle = buildTraceBundle(session, options);
  const pretty = Boolean(options.prettyJson);
  const stringify = (obj) => (pretty ? JSON.stringify(obj, null, 2) : JSON.stringify(obj));

  const zipFiles = [
    { name: "recording.har", data: stringify(bundle.har) },
    { name: "accessibility.json", data: stringify(bundle.accessibility) },
    { name: "interactions.json", data: stringify(bundle.interactions) },
    { name: "metadata.json", data: stringify(bundle.metadata) },
  ];

  // Add per-site sub-bundles after top-level files so single-trace tools read top-level first
  if (!options.filterSite && bundle.metadata.multiSite && Array.isArray(bundle.sites) && bundle.sites.length > 1) {
    for (const sInfo of bundle.sites) {
      const subBundle = buildTraceBundle(session, {
        ...options,
        filterSite: sInfo.site,
        site: sInfo.site,
        actionName: "",
      });
      const dir = `sites/${sanitizeFilename(sInfo.site)}`;
      zipFiles.push(
        { name: `${dir}/recording.har`, data: stringify(subBundle.har) },
        { name: `${dir}/accessibility.json`, data: stringify(subBundle.accessibility) },
        { name: `${dir}/interactions.json`, data: stringify(subBundle.interactions) },
        { name: `${dir}/metadata.json`, data: stringify(subBundle.metadata) },
      );
    }
  }

  const zipBytes = await createZipBytes(zipFiles);

  return {
    zipBytes,
    bundle,
    filename: bundle.filenames.traceZip,
  };
}
