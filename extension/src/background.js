/**
 * yaweb Flow Recorder — Cross-Browser MV3 Background Controller.
 *
 * Works identically as:
 *   - Chrome MV3 Service Worker (CDP chrome.debugger + webRequest + pageHook)
 *   - Firefox MV3 Background Module Script (webRequest.filterResponseData + pageHook)
 *
 * Persists recording sessions to storage.local so service worker restarts
 * or multi-page navigations never drop recorded flow state.
 */

import {
  api,
  browserKind,
  callApi,
  downloadFile,
  getActiveTab,
  getExtensionVersion,
  getTab,
  hasDebugger,
  hasFilterResponseData,
  isFirefox,
  openExtensionPage,
  sendTabMessage,
  setBadge,
  storageGet,
  storageSet,
} from "./lib/browser_api.js";
import {
  buildHarDocument,
  DEFAULT_MAX_BODY_BYTES,
  isHttpUrl,
  isLikelyApiEntry,
  isStaticAssetUrl,
  isStaticResourceType,
  isTextMime,
} from "./lib/har_builder.js";
import {
  buildTraceBundle,
  buildTraceZip,
  extractHostname,
  sanitizeActionName,
} from "./lib/flow_normalizer.js";

const STORAGE_SESSION_KEY = "yaweb_session_v1";
const STORAGE_SETTINGS_KEY = "yaweb_settings_v1";
const MAX_STORED_REQUESTS = 600;
const MAX_STORED_INTERACTIONS = 500;

const DEFAULT_SETTINGS = {
  serverUrl: "http://localhost:55915",
  redactSecrets: true,
  excludeStaticAssets: true,
  useCdpInChrome: true,
  showHud: true,
  compileAll: false,
};

let settings = { ...DEFAULT_SETTINGS };
let session = null;
let cdpAttachedTabId = null;
let saveTimer = null;

// Ephemeral in-flight network maps (keyed by requestId)
const pendingCdp = new Map();
const pendingWebReq = new Map();

// --- Persistence ---
async function loadPersistedState() {
  try {
    const stored = await storageGet([STORAGE_SESSION_KEY, STORAGE_SETTINGS_KEY]);
    if (stored?.[STORAGE_SETTINGS_KEY]) {
      settings = { ...DEFAULT_SETTINGS, ...stored[STORAGE_SETTINGS_KEY] };
    }
    if (stored?.[STORAGE_SESSION_KEY]) {
      session = stored[STORAGE_SESSION_KEY];
    }
  } catch {
    // ignore storage errors on first boot
  }
  await syncBadge();
}

function scheduleSaveSession() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    persistSessionNow().catch(() => {});
  }, 400);
}

async function persistSessionNow() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  await storageSet({
    [STORAGE_SESSION_KEY]: session,
    [STORAGE_SETTINGS_KEY]: settings,
  });
}

function computeLiveStats(sess = session) {
  if (!sess) {
    return { requests: 0, apiRequests: 0, interactions: 0, forms: 0, pages: 0, verifyHints: 0 };
  }
  const reqs = Array.isArray(sess.requests) ? sess.requests : [];
  const apiRequests = reqs.filter((r) => isLikelyApiEntry(r)).length;
  const pages = Array.isArray(sess.pages) ? sess.pages : [];
  const forms = pages.reduce((acc, p) => acc + (Array.isArray(p.forms) ? p.forms.length : 0), 0);
  return {
    requests: reqs.length,
    apiRequests,
    interactions: Array.isArray(sess.interactions) ? sess.interactions.length : 0,
    forms,
    pages: pages.length,
    verifyHints: Array.isArray(sess.verifyHints) ? sess.verifyHints.length : 0,
  };
}

async function syncBadge() {
  if (!session) {
    await setBadge("", "#393939");
    return;
  }
  if (session.status === "recording") {
    await setBadge("REC", "#e67c99");
  } else if (session.status === "paused") {
    await setBadge("PAU", "#eab308");
  } else if (session.status === "stopped") {
    const count = session.requests?.length || 0;
    await setBadge(count > 0 ? String(Math.min(999, count)) : "RDY", "#16a34a");
  } else {
    await setBadge("", "#393939");
  }
}

async function syncContentHud(tabId) {
  if (!tabId) return;
  const active = Boolean(session && (session.status === "recording" || session.status === "paused"));
  const paused = Boolean(session && session.status === "paused");
  try {
    await sendTabMessage(tabId, {
      type: "YAWEB_SET_STATE",
      active,
      paused,
      showHud: settings.showHud,
      startedAtMs: session?.startedAtMs || Date.now(),
      stats: computeLiveStats(),
    });
  } catch {
    // Tab may not have content script injected yet (e.g. chrome:// or loading)
  }
}

// --- Script Injection (MAIN world page hook + Isolated content script) ---
async function injectTabScripts(tabId) {
  if (!tabId || !api?.scripting?.executeScript) return;

  // 1. Inject MAIN-world page_hook.js (works in Chrome 102+ and Firefox 128+)
  try {
    await callApi(api.scripting, "executeScript", {
      target: { tabId },
      world: "MAIN",
      files: ["page_hook.js"],
    });
  } catch {
    // Fallback for Firefox 121-127 without scripting world: "MAIN":
    // inject via web_accessible_resources <script src="...">
    try {
      await callApi(api.scripting, "executeScript", {
        target: { tabId },
        func: () => {
          if (document.getElementById("__yaweb_page_hook_script")) return;
          const rt = typeof browser !== "undefined" ? browser : chrome;
          const s = document.createElement("script");
          s.id = "__yaweb_page_hook_script";
          s.src = rt.runtime.getURL("page_hook.js");
          (document.head || document.documentElement).appendChild(s);
        },
      });
    } catch {
      // Page CSP or restricted origin; webRequest/CDP still captures network!
    }
  }

  // 2. Inject Isolated-world content.js
  try {
    await callApi(api.scripting, "executeScript", {
      target: { tabId },
      files: ["content.js"],
    });
  } catch {
    // Restricted page (chrome://, about:, addons.mozilla.org)
  }

  await syncContentHud(tabId);
}

// --- Record Helpers ---
function pushCapturedRequest(req) {
  if (!session || session.status !== "recording") return;
  if (!isHttpUrl(req.url)) return;
  if (settings.excludeStaticAssets && (isStaticAssetUrl(req.url) || isStaticResourceType(req.resourceType))) {
    return;
  }

  if (!Array.isArray(session.requests)) session.requests = [];
  if (session.requests.length >= MAX_STORED_REQUESTS) {
    // Drop oldest non-API GET entry first if buffer fills
    const dropIdx = session.requests.findIndex((r) => !isLikelyApiEntry(r));
    if (dropIdx >= 0) session.requests.splice(dropIdx, 1);
    else session.requests.shift();
  }

  session.requests.push({
    id: req.id || `req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    ...req,
  });

  scheduleSaveSession();
  syncContentHud(session.tabId).catch(() => {});
}

function recordDomSnapshot(snapshot) {
  if (!session || !snapshot || !snapshot.url) return;
  if (!Array.isArray(session.pages)) session.pages = [];
  session.endUrl = snapshot.url;

  // Replace latest page entry if same URL was captured very recently, keeping richer forms
  const existingIdx = session.pages.findIndex((p) => p.url === snapshot.url);
  if (existingIdx >= 0) {
    const prev = session.pages[existingIdx];
    session.pages[existingIdx] = {
      ...prev,
      ...snapshot,
      forms: snapshot.forms?.length >= (prev.forms?.length || 0) ? snapshot.forms : prev.forms,
    };
  } else {
    session.pages.push(snapshot);
  }
  scheduleSaveSession();
  syncContentHud(session.tabId).catch(() => {});
}

// --- Chrome CDP Debugger Network Capture ---
async function attachCdp(tabId) {
  if (!hasDebugger || !settings.useCdpInChrome) return false;
  if (cdpAttachedTabId === tabId) return true;
  if (cdpAttachedTabId !== null) {
    await detachCdp();
  }
  try {
    await callApi(api.debugger, "attach", { tabId }, "1.3");
    await callApi(api.debugger, "sendCommand", { tabId }, "Network.enable", {
      maxResourceBufferSize: 10 * 1024 * 1024,
      maxTotalBufferSize: 25 * 1024 * 1024,
    });
    cdpAttachedTabId = tabId;
    return true;
  } catch {
    cdpAttachedTabId = null;
    return false;
  }
}

async function detachCdp() {
  if (!hasDebugger || cdpAttachedTabId === null) return;
  const tabId = cdpAttachedTabId;
  cdpAttachedTabId = null;
  pendingCdp.clear();
  try {
    await callApi(api.debugger, "detach", { tabId });
  } catch {
    // Already detached or tab closed
  }
}

function cdpHeadersToList(headersObj) {
  if (!headersObj || typeof headersObj !== "object") return [];
  return Object.entries(headersObj).map(([name, value]) => ({
    name,
    value: value == null ? "" : String(value),
  }));
}

if (hasDebugger && api.debugger.onEvent) {
  api.debugger.onEvent.addListener((source, method, params) => {
    if (!session || session.status !== "recording") return;
    if (source.tabId !== session.tabId) return;

    if (method === "Network.requestWillBeSent") {
      const url = params?.request?.url || "";
      if (!isHttpUrl(url)) return;
      const resourceType = String(params?.type || "other").toLowerCase();
      if (settings.excludeStaticAssets && (isStaticAssetUrl(url) || isStaticResourceType(resourceType))) {
        return;
      }

      const reqHeaders = cdpHeadersToList(params.request?.headers);
      let postData = null;
      if (params.request?.postData) {
        const ct = reqHeaders.find((h) => h.name.toLowerCase() === "content-type")?.value || "";
        postData = {
          mimeType: ct ? ct.split(";")[0].trim() : "",
          text: String(params.request.postData),
        };
      }

      pendingCdp.set(params.requestId, {
        source: "cdp",
        method: String(params.request?.method || "GET").toUpperCase(),
        url,
        resourceType,
        requestHeaders: reqHeaders,
        postData,
        startedAtMs: Math.round((params.wallTime || Date.now() / 1000) * 1000),
        startedDateTime: new Date(Math.round((params.wallTime || Date.now() / 1000) * 1000)).toISOString(),
        cdpTimestamp: params.timestamp || 0,
        pageUrl: params.documentURL || session.endUrl || session.startUrl,
        status: 0,
        statusText: "",
        responseHeaders: [],
        responseMimeType: "",
        responseBody: "",
        responseSize: 0,
      });
    } else if (method === "Network.requestWillBeSentExtraInfo") {
      const rec = pendingCdp.get(params.requestId);
      if (rec && params.headers) {
        rec.requestHeaders = cdpHeadersToList(params.headers);
      }
    } else if (method === "Network.responseReceived") {
      const rec = pendingCdp.get(params.requestId);
      if (!rec) return;
      const resp = params.response || {};
      rec.status = Number(resp.status || 0);
      rec.statusText = String(resp.statusText || "");
      rec.responseHeaders = cdpHeadersToList(resp.headers);
      rec.responseMimeType = String(resp.mimeType || "").split(";")[0].trim();
      rec.httpVersion = resp.protocol ? String(resp.protocol).toUpperCase() : "HTTP/1.1";
    } else if (method === "Network.loadingFinished") {
      const rec = pendingCdp.get(params.requestId);
      if (!rec) return;
      pendingCdp.delete(params.requestId);
      rec.durationMs =
        rec.cdpTimestamp && params.timestamp
          ? Math.max(0, Math.round((params.timestamp - rec.cdpTimestamp) * 1000))
          : Math.max(0, Date.now() - rec.startedAtMs);
      rec.responseSize = Number(params.encodedDataLength || 0);

      const shouldFetchBody =
        rec.status !== 204 &&
        rec.status !== 304 &&
        (isTextMime(rec.responseMimeType) || isLikelyApiEntry(rec));

      if (shouldFetchBody && cdpAttachedTabId === source.tabId) {
        callApi(api.debugger, "sendCommand", { tabId: source.tabId }, "Network.getResponseBody", {
          requestId: params.requestId,
        })
          .then((res) => {
            if (res && typeof res.body === "string") {
              if (res.base64Encoded) {
                try {
                  rec.responseBody = atob(res.body).slice(0, DEFAULT_MAX_BODY_BYTES);
                } catch {
                  rec.responseBody = "";
                }
              } else {
                rec.responseBody = res.body.slice(0, DEFAULT_MAX_BODY_BYTES);
              }
              rec.responseSize = rec.responseSize || rec.responseBody.length;
            }
          })
          .catch(() => {})
          .finally(() => {
            pushCapturedRequest(rec);
          });
      } else {
        pushCapturedRequest(rec);
      }
    } else if (method === "Network.loadingFailed") {
      const rec = pendingCdp.get(params.requestId);
      if (!rec) return;
      pendingCdp.delete(params.requestId);
      rec.durationMs = Math.max(0, Date.now() - rec.startedAtMs);
      rec.statusText = params.errorText || "Failed";
      pushCapturedRequest(rec);
    }
  });

  api.debugger.onDetach?.addListener((source) => {
    if (source.tabId === cdpAttachedTabId) {
      cdpAttachedTabId = null;
      pendingCdp.clear();
      if (session && session.captureMode?.includes("cdp")) {
        session.captureMode = "webRequest+pageHook";
        scheduleSaveSession();
      }
    }
  });
}

// --- Cross-Browser webRequest (+ Firefox filterResponseData for full response bodies!) ---
function decodeRawRequestBody(requestBody) {
  if (!requestBody) return null;
  if (requestBody.formData) {
    return { formData: requestBody.formData, mimeType: "application/x-www-form-urlencoded" };
  }
  if (Array.isArray(requestBody.raw) && requestBody.raw.length > 0) {
    const decoder = new TextDecoder("utf-8", { fatal: false });
    const parts = [];
    for (const chunk of requestBody.raw) {
      if (chunk.bytes) {
        parts.push(decoder.decode(new Uint8Array(chunk.bytes), { stream: true }));
      }
    }
    const text = parts.join("");
    if (text) {
      return { text };
    }
  }
  return null;
}

if (api?.webRequest) {
  const filterSpec = { urls: ["http://*/*", "https://*/*"] };
  const beforeReqExtra = isFirefox && hasFilterResponseData ? ["blocking", "requestBody"] : ["requestBody"];

  api.webRequest.onBeforeRequest.addListener(
    (details) => {
      if (!session || session.status !== "recording") return;
      if (details.tabId !== session.tabId) return;
      if (!isHttpUrl(details.url)) return;

      const resourceType = String(details.type || "other").toLowerCase();
      if (settings.excludeStaticAssets && (isStaticAssetUrl(details.url) || isStaticResourceType(resourceType))) {
        return;
      }

      const startedAtMs = Math.round(details.timeStamp || Date.now());
      const rec = {
        source: "webRequest",
        method: String(details.method || "GET").toUpperCase(),
        url: details.url,
        resourceType,
        requestHeaders: [],
        postData: decodeRawRequestBody(details.requestBody),
        status: 0,
        statusText: "",
        responseHeaders: [],
        responseMimeType: "",
        responseBody: "",
        responseSize: 0,
        startedAtMs,
        startedDateTime: new Date(startedAtMs).toISOString(),
        pageUrl: details.documentUrl || details.originUrl || session.endUrl || session.startUrl,
        bodyReady: !hasFilterResponseData,
        completed: false,
      };
      pendingWebReq.set(details.requestId, rec);

      // Firefox native full response-body capture via filterResponseData (zero debugger banner!)
      if (isFirefox && hasFilterResponseData) {
        try {
          const streamFilter = api.webRequest.filterResponseData(details.requestId);
          const chunks = [];
          let totalBytes = 0;

          streamFilter.ondata = (event) => {
            // Always pass bytes straight through immediately so browsing stays fast
            streamFilter.write(event.data);
            if (totalBytes < DEFAULT_MAX_BODY_BYTES) {
              const view = new Uint8Array(event.data);
              const take = Math.min(view.byteLength, DEFAULT_MAX_BODY_BYTES - totalBytes);
              chunks.push(view.slice(0, take));
              totalBytes += take;
            }
          };

          streamFilter.onstop = () => {
            try {
              streamFilter.close();
            } catch {
              // ignore
            }
            const target = pendingWebReq.get(details.requestId);
            if (target) {
              if (chunks.length > 0 && (isTextMime(target.responseMimeType) || isLikelyApiEntry(target))) {
                const combined = new Uint8Array(totalBytes);
                let off = 0;
                for (const c of chunks) {
                  combined.set(c, off);
                  off += c.byteLength;
                }
                target.responseBody = new TextDecoder("utf-8", { fatal: false }).decode(combined);
                target.responseSize = totalBytes;
              }
              target.bodyReady = true;
              if (target.completed) {
                pendingWebReq.delete(details.requestId);
                pushCapturedRequest(target);
              }
            }
          };

          streamFilter.onerror = () => {
            const target = pendingWebReq.get(details.requestId);
            if (target) {
              target.bodyReady = true;
              if (target.completed) {
                pendingWebReq.delete(details.requestId);
                pushCapturedRequest(target);
              }
            }
          };
        } catch {
          rec.bodyReady = true;
        }
      }
    },
    filterSpec,
    beforeReqExtra,
  );

  const reqHeadersExtra = isFirefox ? ["requestHeaders"] : ["requestHeaders", "extraHeaders"];
  try {
    api.webRequest.onBeforeSendHeaders.addListener(
      (details) => {
        const rec = pendingWebReq.get(details.requestId);
        if (rec && Array.isArray(details.requestHeaders)) {
          rec.requestHeaders = details.requestHeaders.map((h) => ({
            name: h.name,
            value: h.value ?? "",
          }));
        }
      },
      filterSpec,
      reqHeadersExtra,
    );
  } catch {
    api.webRequest.onBeforeSendHeaders.addListener(
      (details) => {
        const rec = pendingWebReq.get(details.requestId);
        if (rec && Array.isArray(details.requestHeaders)) {
          rec.requestHeaders = details.requestHeaders.map((h) => ({
            name: h.name,
            value: h.value ?? "",
          }));
        }
      },
      filterSpec,
      ["requestHeaders"],
    );
  }

  const respHeadersExtra = isFirefox ? ["responseHeaders"] : ["responseHeaders", "extraHeaders"];
  try {
    api.webRequest.onHeadersReceived.addListener(
      (details) => {
        const rec = pendingWebReq.get(details.requestId);
        if (!rec) return;
        rec.status = Number(details.statusCode || 0);
        rec.statusText = String(details.statusLine || "").replace(/^HTTP\/[\d.]+\s+\d+\s*/i, "");
        if (Array.isArray(details.responseHeaders)) {
          rec.responseHeaders = details.responseHeaders.map((h) => ({
            name: h.name,
            value: h.value ?? "",
          }));
          const ct = rec.responseHeaders.find((h) => h.name.toLowerCase() === "content-type")?.value || "";
          rec.responseMimeType = ct.split(";")[0].trim();
        }
      },
      filterSpec,
      respHeadersExtra,
    );
  } catch {
    api.webRequest.onHeadersReceived.addListener(
      (details) => {
        const rec = pendingWebReq.get(details.requestId);
        if (!rec) return;
        rec.status = Number(details.statusCode || 0);
        if (Array.isArray(details.responseHeaders)) {
          rec.responseHeaders = details.responseHeaders.map((h) => ({
            name: h.name,
            value: h.value ?? "",
          }));
          const ct = rec.responseHeaders.find((h) => h.name.toLowerCase() === "content-type")?.value || "";
          rec.responseMimeType = ct.split(";")[0].trim();
        }
      },
      filterSpec,
      ["responseHeaders"],
    );
  }

  api.webRequest.onCompleted.addListener((details) => {
    const rec = pendingWebReq.get(details.requestId);
    if (!rec) return;
    // Skip duplicate webRequest record when Chrome CDP is actively capturing the exact same tab
    if (cdpAttachedTabId !== null && details.tabId === cdpAttachedTabId) {
      pendingWebReq.delete(details.requestId);
      return;
    }
    rec.status = Number(details.statusCode || rec.status || 200);
    rec.durationMs = Math.max(0, Math.round((details.timeStamp || Date.now()) - rec.startedAtMs));
    rec.completed = true;
    if (rec.bodyReady) {
      pendingWebReq.delete(details.requestId);
      pushCapturedRequest(rec);
    }
  }, filterSpec);

  api.webRequest.onErrorOccurred.addListener((details) => {
    pendingWebReq.delete(details.requestId);
  }, filterSpec);
}

// --- Multi-Page Navigation Tracking ---
if (api?.webNavigation?.onCommitted) {
  api.webNavigation.onCommitted.addListener((details) => {
    if (!session || session.status !== "recording") return;
    if (details.tabId !== session.tabId || details.frameId !== 0) return;
    if (!isHttpUrl(details.url)) return;

    session.endUrl = details.url;
    session.interactions.push({
      id: `nav_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      action: "goto",
      url: details.url,
      pageUrl: details.url,
      timestamp: Date.now(),
      isoTime: new Date().toISOString(),
    });
    scheduleSaveSession();
    injectTabScripts(details.tabId).catch(() => {});
  });
}

if (api?.tabs?.onUpdated) {
  api.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (!session || session.status !== "recording") return;
    if (tabId !== session.tabId) return;
    if (changeInfo.status === "complete" && isHttpUrl(tab?.url)) {
      session.endUrl = tab.url;
      injectTabScripts(tabId).catch(() => {});
    }
  });
}

if (api?.tabs?.onRemoved) {
  api.tabs.onRemoved.addListener((tabId) => {
    if (session && session.tabId === tabId && (session.status === "recording" || session.status === "paused")) {
      stopRecording(false).catch(() => {});
    }
  });
}

// --- Session Lifecycle ---
async function startRecording(options = {}) {
  const tab = options.tabId ? await getTab(options.tabId) : await getActiveTab();
  if (!tab || !tab.id) {
    throw new Error("No active tab found to record.");
  }
  if (!isHttpUrl(tab.url || "")) {
    throw new Error("Switch to an http:// or https:// website tab before recording.");
  }

  // Detach any prior debugger session
  await detachCdp();
  pendingWebReq.clear();

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const site = (options.site || extractHostname(tab.url)).trim().toLowerCase();
  const actionName = sanitizeActionName(options.actionName || "");

  let cdpActive = false;
  if (hasDebugger && settings.useCdpInChrome) {
    cdpActive = await attachCdp(tab.id);
  }

  const captureMode = cdpActive
    ? "cdp+pageHook"
    : isFirefox && hasFilterResponseData
      ? "webRequestFilter+pageHook"
      : "webRequest+pageHook";

  session = {
    id: `sess_${nowMs}`,
    status: "recording",
    tabId: tab.id,
    site,
    actionName,
    startUrl: tab.url,
    endUrl: tab.url,
    startTitle: tab.title || "",
    startedAt: nowIso,
    startedAtMs: nowMs,
    endedAt: null,
    browser: browserKind,
    captureMode,
    extensionVersion: getExtensionVersion(),
    requests: [],
    interactions: [
      {
        id: `nav_start_${nowMs}`,
        action: "goto",
        url: tab.url,
        pageUrl: tab.url,
        pageTitle: tab.title || "",
        timestamp: nowMs,
        isoTime: nowIso,
      },
    ],
    pages: [],
    verifyHints: [],
  };

  await persistSessionNow();
  await syncBadge();
  await injectTabScripts(tab.id);

  // Request an immediate DOM snapshot from the newly injected content script
  try {
    const snapResp = await sendTabMessage(tab.id, { type: "YAWEB_CAPTURE_SNAPSHOT" });
    if (snapResp?.snapshot) {
      recordDomSnapshot(snapResp.snapshot);
    }
  } catch {
    // Content script will push its snapshot on ready
  }

  return getPublicState();
}

async function pauseRecording() {
  if (!session || session.status !== "recording") return getPublicState();
  session.status = "paused";
  await persistSessionNow();
  await syncBadge();
  await syncContentHud(session.tabId);
  return getPublicState();
}

async function resumeRecording() {
  if (!session || session.status !== "paused") return getPublicState();
  session.status = "recording";
  await persistSessionNow();
  await syncBadge();
  await syncContentHud(session.tabId);
  return getPublicState();
}

async function stopRecording(openReview = false) {
  if (!session) return getPublicState();
  const tabId = session.tabId;

  // Capture one final DOM snapshot before stopping
  if (tabId) {
    try {
      const snapResp = await sendTabMessage(tabId, { type: "YAWEB_CAPTURE_SNAPSHOT" });
      if (snapResp?.snapshot) {
        recordDomSnapshot(snapResp.snapshot);
      }
    } catch {
      // ignore if tab closed or navigated
    }
  }

  session.status = "stopped";
  session.endedAt = new Date().toISOString();
  await detachCdp();
  pendingWebReq.clear();
  await persistSessionNow();
  await syncBadge();
  if (tabId) {
    await syncContentHud(tabId);
  }

  if (openReview) {
    await openExtensionPage("review.html");
  }
  return getPublicState();
}

async function clearSession() {
  const prevTabId = session?.tabId;
  await detachCdp();
  pendingWebReq.clear();
  session = null;
  await persistSessionNow();
  await syncBadge();
  if (prevTabId) {
    await syncContentHud(prevTabId);
  }
  return getPublicState();
}

function getPublicState() {
  return {
    browser: browserKind,
    hasDebugger,
    hasFilterResponseData,
    settings,
    session: session
      ? {
          id: session.id,
          status: session.status,
          tabId: session.tabId,
          site: session.site,
          actionName: session.actionName,
          startUrl: session.startUrl,
          endUrl: session.endUrl,
          startedAt: session.startedAt,
          endedAt: session.endedAt,
          captureMode: session.captureMode,
          stats: computeLiveStats(session),
        }
      : null,
  };
}

// --- Direct Server Compilation ---
async function checkYawebServer(serverUrl) {
  const base = String(serverUrl || settings.serverUrl || DEFAULT_SETTINGS.serverUrl).replace(/\/+$/, "");
  const res = await fetch(`${base}/health`, { method: "GET" });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return await res.json();
}

async function compileSessionToServer(options = {}) {
  if (!session) throw new Error("No recorded session available to compile.");
  const base = String(options.serverUrl || settings.serverUrl || DEFAULT_SETTINGS.serverUrl).replace(/\/+$/, "");
  const selectedIds = Array.isArray(options.selectedRequestIds)
    ? new Set(options.selectedRequestIds)
    : null;
  const excludedStepIds = Array.isArray(options.excludedInteractionIds)
    ? new Set(options.excludedInteractionIds)
    : null;

  const bundle = buildTraceBundle(session, {
    site: options.site ?? session.site,
    actionName: options.actionName ?? session.actionName,
    redactSecrets: options.redactSecrets ?? settings.redactSecrets,
    excludeStaticAssets: options.excludeStaticAssets ?? settings.excludeStaticAssets,
    selectedRequestIds: selectedIds,
    excludedInteractionIds: excludedStepIds,
  });

  const payload = {
    site: bundle.metadata.site,
    actionName: bundle.metadata.actionName || "",
    compileAll: Boolean(options.compileAll ?? settings.compileAll),
    har: bundle.har,
    accessibility: bundle.accessibility,
    interactions: bundle.interactions,
    metadata: bundle.metadata,
  };

  const res = await fetch(`${base}/api/traces/compile`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.message || data.error || `Server responded with HTTP ${res.status}`);
  }
  return data;
}

// --- Runtime Message Router ---
api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string") return false;

  const handle = async () => {
    await stateReadyPromise;

    switch (msg.type) {
      case "YAWEB_GET_STATE":
        return getPublicState();

      case "YAWEB_GET_FULL_SESSION":
        return {
          ...getPublicState(),
          fullSession: session,
        };

      case "YAWEB_UPDATE_SETTINGS":
        settings = { ...settings, ...(msg.settings || {}) };
        await persistSessionNow();
        if (session?.tabId) {
          await syncContentHud(session.tabId);
        }
        return getPublicState();

      case "YAWEB_UPDATE_SESSION_META":
        if (session) {
          if (typeof msg.site === "string") session.site = msg.site.trim().toLowerCase();
          if (typeof msg.actionName === "string") session.actionName = sanitizeActionName(msg.actionName);
          if (Array.isArray(msg.verifyHints)) session.verifyHints = msg.verifyHints;
          await persistSessionNow();
        }
        return getPublicState();

      case "YAWEB_START_RECORDING":
        return await startRecording(msg.options || {});

      case "YAWEB_PAUSE_RECORDING":
        return await pauseRecording();

      case "YAWEB_RESUME_RECORDING":
        return await resumeRecording();

      case "YAWEB_STOP_RECORDING":
        return await stopRecording(Boolean(msg.openReview));

      case "YAWEB_CLEAR_SESSION":
        return await clearSession();

      case "YAWEB_OPEN_REVIEW":
        await openExtensionPage("review.html");
        return { ok: true };

      case "YAWEB_TOGGLE_VERIFY_PICKER":
        if (session?.tabId) {
          await sendTabMessage(session.tabId, { type: "YAWEB_TOGGLE_VERIFY_PICKER", enabled: msg.enabled });
        }
        return { ok: true };

      case "YAWEB_CONTENT_READY": {
        const senderTabId = sender?.tab?.id;
        if (session && senderTabId === session.tabId && (session.status === "recording" || session.status === "paused")) {
          return {
            active: true,
            paused: session.status === "paused",
            showHud: settings.showHud,
            startedAtMs: session.startedAtMs,
            stats: computeLiveStats(),
          };
        }
        return { active: false };
      }

      case "YAWEB_INTERACTION": {
        const senderTabId = sender?.tab?.id;
        if (session && session.status === "recording" && senderTabId === session.tabId && msg.interaction) {
          if (!Array.isArray(session.interactions)) session.interactions = [];
          if (session.interactions.length < MAX_STORED_INTERACTIONS) {
            session.interactions.push(msg.interaction);
          }
          if (msg.interaction.pageUrl) session.endUrl = msg.interaction.pageUrl;
          scheduleSaveSession();
          syncContentHud(session.tabId).catch(() => {});
        }
        return { ok: true };
      }

      case "YAWEB_DOM_SNAPSHOT": {
        const senderTabId = sender?.tab?.id;
        if (session && senderTabId === session.tabId && msg.snapshot) {
          recordDomSnapshot(msg.snapshot);
        }
        return { ok: true };
      }

      case "YAWEB_PAGE_NETWORK": {
        const senderTabId = sender?.tab?.id;
        if (session && session.status === "recording" && senderTabId === session.tabId && msg.entry) {
          pushCapturedRequest(msg.entry);
        }
        return { ok: true };
      }

      case "YAWEB_ADD_VERIFY_HINT": {
        const senderTabId = sender?.tab?.id;
        if (session && senderTabId === session.tabId && msg.hint) {
          if (!Array.isArray(session.verifyHints)) session.verifyHints = [];
          const exists = session.verifyHints.some(
            (h) => h.kind === msg.hint.kind && h.selector === msg.hint.selector,
          );
          if (!exists) {
            session.verifyHints.push(msg.hint);
            await persistSessionNow();
            syncContentHud(session.tabId).catch(() => {});
          }
        }
        return { ok: true };
      }

      case "YAWEB_EXPORT_ZIP": {
        if (!session) throw new Error("No recorded session to export.");
        const opts = msg.options || {};
        const { zipBytes, filename } = await buildTraceZip(session, {
          site: opts.site ?? session.site,
          actionName: opts.actionName ?? session.actionName,
          redactSecrets: opts.redactSecrets ?? settings.redactSecrets,
          excludeStaticAssets: opts.excludeStaticAssets ?? settings.excludeStaticAssets,
          selectedRequestIds: Array.isArray(opts.selectedRequestIds) ? new Set(opts.selectedRequestIds) : null,
          excludedInteractionIds: Array.isArray(opts.excludedInteractionIds)
            ? new Set(opts.excludedInteractionIds)
            : null,
        });
        return await downloadFile(zipBytes, filename, "application/zip", Boolean(opts.saveAs));
      }

      case "YAWEB_EXPORT_HAR": {
        if (!session) throw new Error("No recorded session to export.");
        const opts = msg.options || {};
        const bundle = buildTraceBundle(session, {
          site: opts.site ?? session.site,
          actionName: opts.actionName ?? session.actionName,
          redactSecrets: opts.redactSecrets ?? settings.redactSecrets,
          excludeStaticAssets: opts.excludeStaticAssets ?? settings.excludeStaticAssets,
          selectedRequestIds: Array.isArray(opts.selectedRequestIds) ? new Set(opts.selectedRequestIds) : null,
        });
        const harJson = JSON.stringify(bundle.har, null, 2);
        return await downloadFile(harJson, bundle.filenames.har, "application/json", Boolean(opts.saveAs));
      }

      case "YAWEB_CHECK_SERVER":
        return await checkYawebServer(msg.serverUrl);

      case "YAWEB_COMPILE_TO_SERVER":
        return await compileSessionToServer(msg.options || {});

      default:
        return { ok: false, error: `Unknown message type: ${msg.type}` };
    }
  };

  handle()
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));

  return true; // Keep message channel open for async response
});

const stateReadyPromise = loadPersistedState();
