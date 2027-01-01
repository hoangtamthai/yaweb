/**
 * Standard HAR 1.2 builder, normalizer, static-asset filter, sensitive-data redactor,
 * and multi-source request merger (CDP / Firefox webRequest / Page fetch+XHR hook)
 * tailored for yaweb (OpenAgentWeb).
 */

export const REDACTED_VALUE = "[REDACTED]";
export const DEFAULT_MAX_BODY_BYTES = 512 * 1024; // 512 KiB per payload

export const STATIC_EXTENSIONS = [
  ".js",
  ".mjs",
  ".cjs",
  ".css",
  ".map",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".svg",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".mp4",
  ".webm",
  ".mp3",
  ".wav",
  ".ogg",
  ".wasm",
];

const SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-access-token",
  "x-csrf-token",
  "x-xsrf-token",
  "x-session-token",
  "api-key",
  "apikey",
]);

const SENSITIVE_FIELD_RE = /(passw(or)?d|pwd|secret|token|api[_-]?key|auth[_-]?key|credit[_-]?card|card[_-]?num|cvv|cvc|ssn)/i;

const TEXT_MIME_RE =
  /(json|text\/|xml|javascript|ecmascript|x-www-form-urlencoded|graphql|event-stream|problem\+json)/i;

export function isHttpUrl(rawUrl) {
  return typeof rawUrl === "string" && (rawUrl.startsWith("http://") || rawUrl.startsWith("https://"));
}

export function isStaticAssetUrl(rawUrl) {
  if (!isHttpUrl(rawUrl)) return true;
  try {
    const pathname = new URL(rawUrl).pathname.toLowerCase();
    return STATIC_EXTENSIONS.some((ext) => pathname.endsWith(ext));
  } catch {
    return false;
  }
}

export function isStaticResourceType(resourceType) {
  const rt = String(resourceType || "").toLowerCase();
  return (
    rt === "stylesheet" ||
    rt === "image" ||
    rt === "imageset" ||
    rt === "media" ||
    rt === "font" ||
    rt === "script" ||
    rt === "manifest" ||
    rt === "csp_report"
  );
}

export function isTextMime(mimeType) {
  if (!mimeType) return false;
  return TEXT_MIME_RE.test(String(mimeType));
}

export function extractRegistrableDomain(hostname) {
  const host = String(hostname || "")
    .toLowerCase()
    .replace(/:\d+$/, "");
  if (!host || host === "localhost" || /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return host;
  }
  const parts = host.split(".").filter(Boolean);
  if (parts.length <= 2) return host;
  // Handle common two-part public suffixes (co.uk, com.au, co.jp, etc.)
  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  const multiTld = new Set(["co.uk", "org.uk", "ac.uk", "com.au", "co.jp", "co.nz", "com.br", "co.in"]);
  if (multiTld.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return lastTwo;
}

export function hostMatchesSite(candidateHost, siteDomain) {
  const h = String(candidateHost || "").toLowerCase();
  const s = String(siteDomain || "").toLowerCase();
  if (!h || !s) return true;
  if (h === s) return true;
  if (h.endsWith(`.${s}`) || s.endsWith(`.${h}`)) return true;
  return extractRegistrableDomain(h) === extractRegistrableDomain(s);
}

/**
 * Redact sensitive header values while preserving structural metadata that yaweb's
 * compiler needs (e.g. auth scheme like "Bearer" and Cookie names for cookie_vault).
 */
export function redactHeaderValue(headerName, rawValue) {
  const lower = String(headerName || "").toLowerCase();
  const val = String(rawValue || "");
  if (!SENSITIVE_HEADERS.has(lower)) return val;

  if (lower === "authorization" || lower === "proxy-authorization") {
    const trimmed = val.trim();
    const spaceIdx = trimmed.indexOf(" ");
    if (spaceIdx > 0 && spaceIdx < 24) {
      const scheme = trimmed.slice(0, spaceIdx);
      return `${scheme} ${REDACTED_VALUE}`;
    }
    return REDACTED_VALUE;
  }

  if (lower === "cookie") {
    return val
      .split(";")
      .map((part) => {
        const trimmed = part.trim();
        if (!trimmed) return "";
        const eq = trimmed.indexOf("=");
        if (eq > 0) {
          return `${trimmed.slice(0, eq).trim()}=${REDACTED_VALUE}`;
        }
        return REDACTED_VALUE;
      })
      .filter(Boolean)
      .join("; ");
  }

  if (lower === "set-cookie") {
    const parts = val.split(";");
    const first = (parts[0] || "").trim();
    const eq = first.indexOf("=");
    if (eq > 0) {
      const rest = parts.slice(1).join(";");
      return `${first.slice(0, eq).trim()}=${REDACTED_VALUE}${rest ? `;${rest}` : ""}`;
    }
    return REDACTED_VALUE;
  }

  return REDACTED_VALUE;
}

export function normalizeHeaders(headers, redactSecrets = true) {
  const list = [];
  if (Array.isArray(headers)) {
    for (const item of headers) {
      if (!item || !item.name) continue;
      const name = String(item.name);
      const rawVal = item.value == null ? "" : String(item.value);
      const value = redactSecrets ? redactHeaderValue(name, rawVal) : rawVal;
      list.push({ name, value });
    }
  } else if (headers && typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      const name = String(k);
      const rawVal = Array.isArray(v) ? v.join(", ") : v == null ? "" : String(v);
      const value = redactSecrets ? redactHeaderValue(name, rawVal) : rawVal;
      list.push({ name, value });
    }
  }
  return list;
}

export function parseQueryString(rawUrl, redactSecrets = true) {
  const out = [];
  try {
    const parsed = new URL(rawUrl);
    for (const [name, val] of parsed.searchParams.entries()) {
      const value = redactSecrets && SENSITIVE_FIELD_RE.test(name) ? REDACTED_VALUE : val;
      out.push({ name, value });
    }
  } catch {
    // ignore malformed URL
  }
  return out;
}

export function redactUrlQueryIfNeeded(rawUrl, redactSecrets = true) {
  if (!redactSecrets || !isHttpUrl(rawUrl)) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    let mutated = false;
    for (const [key] of parsed.searchParams.entries()) {
      if (SENSITIVE_FIELD_RE.test(key)) {
        parsed.searchParams.set(key, REDACTED_VALUE);
        mutated = true;
      }
    }
    return mutated ? parsed.toString() : rawUrl;
  } catch {
    return rawUrl;
  }
}

export function redactJsonValue(val) {
  if (Array.isArray(val)) {
    return val.map((item) => redactJsonValue(item));
  }
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (SENSITIVE_FIELD_RE.test(k) && (typeof v === "string" || typeof v === "number")) {
        out[k] = REDACTED_VALUE;
      } else {
        out[k] = redactJsonValue(v);
      }
    }
    return out;
  }
  return val;
}

export function parseFormUrlEncoded(text, redactSecrets = true) {
  const params = [];
  const encodedParts = [];
  try {
    const sp = new URLSearchParams(text);
    for (const [name, rawVal] of sp.entries()) {
      const value = redactSecrets && SENSITIVE_FIELD_RE.test(name) ? REDACTED_VALUE : rawVal;
      params.push({ name, value });
      encodedParts.push(`${encodeURIComponent(name)}=${encodeURIComponent(value)}`);
    }
  } catch {
    return { params: [], text };
  }
  return { params, text: encodedParts.join("&") };
}

export function truncateBody(text, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  if (typeof text !== "string") return { text: "", truncated: false, byteSize: 0 };
  const byteSize = new TextEncoder().encode(text).length;
  if (byteSize <= maxBytes) {
    return { text, truncated: false, byteSize };
  }
  // Slice conservatively by char length
  const sliced = text.slice(0, Math.max(256, Math.floor(maxBytes * 0.9)));
  return { text: sliced, truncated: true, byteSize };
}

export function normalizePostData(rawPostData, headers = [], redactSecrets = true, maxBodyBytes = DEFAULT_MAX_BODY_BYTES) {
  if (!rawPostData) return undefined;

  let mimeType = "";
  let text = "";
  let params = [];

  if (typeof rawPostData === "string") {
    text = rawPostData;
  } else if (typeof rawPostData === "object") {
    mimeType = String(rawPostData.mimeType || "");
    if (typeof rawPostData.text === "string") {
      text = rawPostData.text;
    }
    if (Array.isArray(rawPostData.params) && rawPostData.params.length > 0) {
      params = rawPostData.params.map((p) => {
        const name = String(p.name || "");
        const rawVal = p.value == null ? "" : String(p.value);
        const value = redactSecrets && SENSITIVE_FIELD_RE.test(name) ? REDACTED_VALUE : rawVal;
        return { name, value };
      });
    } else if (rawPostData.formData && typeof rawPostData.formData === "object") {
      // Chrome / Firefox webRequest requestBody.formData shape: { key: [val1, ...] }
      mimeType = mimeType || "application/x-www-form-urlencoded";
      const sp = new URLSearchParams();
      for (const [k, vals] of Object.entries(rawPostData.formData)) {
        const arr = Array.isArray(vals) ? vals : [vals];
        for (const v of arr) {
          const rawVal = v == null ? "" : String(v);
          const value = redactSecrets && SENSITIVE_FIELD_RE.test(k) ? REDACTED_VALUE : rawVal;
          params.push({ name: k, value });
          sp.append(k, value);
        }
      }
      text = sp.toString();
    }
  }

  if (!mimeType) {
    const ctHeader = headers.find((h) => h.name.toLowerCase() === "content-type");
    if (ctHeader?.value) {
      mimeType = ctHeader.value.split(";")[0].trim();
    }
  }

  const trimmed = text.trim();
  if (!mimeType && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
    mimeType = "application/json";
  }

  // Redact sensitive fields inside JSON or form-urlencoded bodies
  if (redactSecrets && trimmed) {
    if (mimeType.toLowerCase().includes("json") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        text = JSON.stringify(redactJsonValue(parsed));
      } catch {
        // leave unparseable body untouched
      }
    } else if (mimeType.toLowerCase().includes("x-www-form-urlencoded")) {
      const parsedForm = parseFormUrlEncoded(text, true);
      text = parsedForm.text;
      if (params.length === 0) params = parsedForm.params;
    }
  } else if (mimeType.toLowerCase().includes("x-www-form-urlencoded") && params.length === 0 && trimmed) {
    params = parseFormUrlEncoded(text, false).params;
  }

  const { text: safeText } = truncateBody(text, maxBodyBytes);
  if (!safeText && params.length === 0) return undefined;

  const out = {
    mimeType: mimeType || "text/plain",
    text: safeText,
  };
  if (params.length > 0) {
    out.params = params;
  }
  return out;
}

export function isLikelyApiEntry(entry) {
  const method = String(entry?.method || entry?.request?.method || "GET").toUpperCase();
  const rt = String(entry?.resourceType || entry?._resourceType || "").toLowerCase();
  const respMime = String(entry?.responseMimeType || entry?.response?.content?.mimeType || "").toLowerCase();
  const url = String(entry?.url || entry?.request?.url || "").toLowerCase();

  if (rt === "fetch" || rt === "xhr" || rt === "xmlhttprequest") return true;
  if (respMime.includes("json") || respMime.includes("graphql")) return true;
  if (method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE") return true;
  if (url.includes("/api/") || url.includes("/graphql") || url.includes("/v1/") || url.includes("/v2/")) {
    return true;
  }
  return false;
}

/**
 * Merge network entries captured from overlapping layers (e.g. Chrome CDP + pageHook,
 * or Firefox webRequest + pageHook) so each real HTTP call appears once with maximal fidelity.
 */
export function mergeCapturedRequests(rawRequests = []) {
  const sorted = [...rawRequests].sort((a, b) => (a.startedAtMs || 0) - (b.startedAtMs || 0));
  const merged = [];

  for (const item of sorted) {
    if (!item || !isHttpUrl(item.url)) continue;

    const method = String(item.method || "GET").toUpperCase();
    const ts = Number(item.startedAtMs || 0);

    // Look for a recent matching entry from a different source within 1500ms
    let match = null;
    for (let i = merged.length - 1; i >= 0; i--) {
      const prev = merged[i];
      if (ts - (prev.startedAtMs || 0) > 1500) break;
      if (prev.method === method && prev.url === item.url && prev.source !== item.source) {
        match = prev;
        break;
      }
    }

    if (!match) {
      merged.push({
        ...item,
        method,
        sources: [item.source || "unknown"],
      });
      continue;
    }

    // Merge richer details: prefer cdp/webRequest headers & timings, fill any missing body/correlation
    const preferIncoming =
      (item.source === "cdp" || item.source === "webRequest") && match.source === "pageHook";

    if (preferIncoming) {
      match.source = item.source;
      if (item.requestHeaders?.length) match.requestHeaders = item.requestHeaders;
      if (item.responseHeaders?.length) match.responseHeaders = item.responseHeaders;
      if (item.status) match.status = item.status;
      if (item.statusText) match.statusText = item.statusText;
      if (item.durationMs != null) match.durationMs = item.durationMs;
      if (item.resourceType) match.resourceType = item.resourceType;
      if (item.responseMimeType) match.responseMimeType = item.responseMimeType;
      if (item.responseBody && !match.responseBody) match.responseBody = item.responseBody;
      if (item.postData && !match.postData) match.postData = item.postData;
    } else {
      if (!match.requestHeaders?.length && item.requestHeaders?.length) {
        match.requestHeaders = item.requestHeaders;
      }
      if (!match.responseHeaders?.length && item.responseHeaders?.length) {
        match.responseHeaders = item.responseHeaders;
      }
      if (!match.postData && item.postData) match.postData = item.postData;
      if (!match.responseBody && item.responseBody) match.responseBody = item.responseBody;
      if (!match.responseMimeType && item.responseMimeType) match.responseMimeType = item.responseMimeType;
      if (!match.status && item.status) match.status = item.status;
    }

    if (!match.triggeredByStepId && item.triggeredByStepId) {
      match.triggeredByStepId = item.triggeredByStepId;
    }
    if (!match.pageUrl && item.pageUrl) {
      match.pageUrl = item.pageUrl;
    }
    if (!match.sources.includes(item.source || "unknown")) {
      match.sources.push(item.source || "unknown");
    }
  }

  return merged;
}

/**
 * Convert a session's captured requests and pages into a strict HAR 1.2 document.
 */
export function buildHarDocument(session, options = {}) {
  const redactSecrets = options.redactSecrets !== false;
  const excludeStaticAssets = options.excludeStaticAssets !== false;
  const onlySelectedIds = options.selectedRequestIds instanceof Set ? options.selectedRequestIds : null;
  const filterSite = String(options.filterSite || "").trim().toLowerCase();
  const maxBodyBytes = options.maxBodyBytes || DEFAULT_MAX_BODY_BYTES;
  const browserName = options.browserName || (session?.browser === "firefox" ? "Firefox" : "Chrome");
  const extensionVersion = options.extensionVersion || session?.extensionVersion || "0.1.0";

  const pages = [];
  const pageIdByUrl = new Map();
  const rawPages = Array.isArray(session?.pages) ? session.pages : [];

  rawPages.forEach((p, idx) => {
    const url = p.url || "";
    let pageHost = String(p.site || "").toLowerCase();
    if (!pageHost && isHttpUrl(url)) {
      try {
        pageHost = new URL(url).hostname.toLowerCase();
      } catch {
        pageHost = "";
      }
    }
    if (filterSite && pageHost && !hostMatchesSite(pageHost, filterSite)) {
      return;
    }
    const id = `page_${pages.length + 1}`;
    if (url && !pageIdByUrl.has(url)) {
      pageIdByUrl.set(url, id);
    }
    pages.push({
      startedDateTime: p.capturedAt || session?.startedAt || new Date().toISOString(),
      id,
      title: p.title || url || `Page ${idx + 1}`,
      pageTimings: {
        onContentLoad: -1,
        onLoad: -1,
      },
      _url: url,
      _site: pageHost || undefined,
      _tabId: p.tabId ?? undefined,
    });
  });

  if (pages.length === 0 && session?.startUrl) {
    let startHost = "";
    try {
      startHost = new URL(session.startUrl).hostname.toLowerCase();
    } catch {
      startHost = "";
    }
    if (!filterSite || !startHost || hostMatchesSite(startHost, filterSite)) {
      pages.push({
        startedDateTime: session.startedAt || new Date().toISOString(),
        id: "page_1",
        title: session.startTitle || session.startUrl,
        pageTimings: { onContentLoad: -1, onLoad: -1 },
        _url: session.startUrl,
        _site: startHost || undefined,
      });
      pageIdByUrl.set(session.startUrl, "page_1");
    }
  }

  const mergedRequests = mergeCapturedRequests(session?.requests || []);
  const entries = [];

  for (const req of mergedRequests) {
    if (onlySelectedIds && req.id && !onlySelectedIds.has(req.id)) {
      continue;
    }
    if (excludeStaticAssets && (isStaticAssetUrl(req.url) || isStaticResourceType(req.resourceType))) {
      continue;
    }
    let reqHost = "";
    try {
      reqHost = new URL(req.url).hostname.toLowerCase();
    } catch {
      reqHost = "";
    }
    const reqPageHost = String(req.site || "").toLowerCase();
    if (filterSite) {
      const matchesReqHost = reqHost && hostMatchesSite(reqHost, filterSite);
      const matchesPageSite = reqPageHost && hostMatchesSite(reqPageHost, filterSite);
      if (!matchesReqHost && !matchesPageSite) {
        continue;
      }
    }

    const safeUrl = redactUrlQueryIfNeeded(req.url, redactSecrets);
    const reqHeaders = normalizeHeaders(req.requestHeaders || [], redactSecrets);
    const respHeaders = normalizeHeaders(req.responseHeaders || [], redactSecrets);
    const queryString = parseQueryString(req.url, redactSecrets);
    const postData = normalizePostData(req.postData, reqHeaders, redactSecrets, maxBodyBytes);

    let respMime = req.responseMimeType || "";
    if (!respMime) {
      const ct = respHeaders.find((h) => h.name.toLowerCase() === "content-type");
      if (ct?.value) respMime = ct.value.split(";")[0].trim();
    }

    let respText = typeof req.responseBody === "string" ? req.responseBody : "";
    let respSize = Number(req.responseSize || 0);
    let respTruncated = false;

    if (respText && redactSecrets && respMime.toLowerCase().includes("json")) {
      try {
        const parsed = JSON.parse(respText);
        respText = JSON.stringify(redactJsonValue(parsed));
      } catch {
        // leave non-JSON text as-is
      }
    }

    if (respText) {
      const trunc = truncateBody(respText, maxBodyBytes);
      respText = trunc.text;
      respTruncated = trunc.truncated;
      respSize = respSize || trunc.byteSize;
    }

    const bodySize = postData?.text ? new TextEncoder().encode(postData.text).length : 0;
    const duration = Math.max(0, Math.round(Number(req.durationMs || 0)));
    const pageref = (req.pageUrl && pageIdByUrl.get(req.pageUrl)) || (pages[0]?.id ?? "page_1");

    const harReq = {
      method: String(req.method || "GET").toUpperCase(),
      url: safeUrl,
      httpVersion: req.httpVersion || "HTTP/1.1",
      cookies: [],
      headers: reqHeaders,
      queryString,
      headersSize: -1,
      bodySize,
    };
    if (postData) {
      harReq.postData = postData;
    }

    const content = {
      size: respSize,
      mimeType: respMime || "application/octet-stream",
    };
    if (respText && (isTextMime(respMime) || respText.trim().startsWith("{") || respText.trim().startsWith("["))) {
      content.text = respText;
    }
    if (respTruncated) {
      content._truncated = true;
    }

    const redirectHeader = respHeaders.find((h) => h.name.toLowerCase() === "location");
    const harEntry = {
      pageref,
      startedDateTime: req.startedDateTime || new Date(req.startedAtMs || Date.now()).toISOString(),
      time: duration,
      request: harReq,
      response: {
        status: Number(req.status || 200),
        statusText: String(req.statusText || ""),
        httpVersion: req.httpVersion || "HTTP/1.1",
        cookies: [],
        headers: respHeaders,
        content,
        redirectURL: redirectHeader?.value || "",
        headersSize: -1,
        bodySize: respSize,
      },
      cache: {},
      timings: {
        send: 0,
        wait: duration,
        receive: 0,
      },
      _resourceType: req.resourceType || (isLikelyApiEntry(req) ? "fetch" : "other"),
      _yaweb: {
        id: req.id || "",
        source: req.source || "unknown",
        sources: req.sources || [req.source || "unknown"],
        triggeredByStepId: req.triggeredByStepId || null,
        pageUrl: req.pageUrl || null,
        site: reqPageHost || reqHost || null,
        requestHost: reqHost || null,
        tabId: req.tabId ?? null,
        isApi: isLikelyApiEntry(req),
      },
    };

    entries.push(harEntry);
  }

  return {
    log: {
      version: "1.2",
      creator: {
        name: "yaweb-flow-recorder",
        version: extensionVersion,
      },
      browser: {
        name: browserName,
        version: options.browserVersion || "",
      },
      pages,
      entries,
    },
  };
}
