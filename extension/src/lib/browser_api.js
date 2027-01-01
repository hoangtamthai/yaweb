/**
 * Cross-browser WebExtension API wrapper (Chrome MV3 + Firefox MV3).
 * Normalizes callback vs Promise APIs, feature detection, and file downloads
 * across service workers, background scripts, popups, and extension tabs.
 */

const rawBrowser = typeof globalThis.browser !== "undefined" ? globalThis.browser : null;
const rawChrome = typeof globalThis.chrome !== "undefined" ? globalThis.chrome : null;
const rootApi = rawBrowser || rawChrome;

export const isFirefox = Boolean(
  rawBrowser &&
    (typeof rawBrowser.runtime?.getBrowserInfo === "function" ||
      typeof rawBrowser.webRequest?.filterResponseData === "function"),
);

export const browserKind = isFirefox ? "firefox" : "chrome";

export const hasDebugger = Boolean(rootApi?.debugger && typeof rootApi.debugger.attach === "function");

export const hasFilterResponseData = Boolean(
  rootApi?.webRequest && typeof rootApi.webRequest.filterResponseData === "function",
);

export const api = rootApi;

/**
 * Call a WebExtension API method that may return a Promise (Firefox / modern Chrome)
 * or accept a trailing callback (older Chrome / debugger APIs).
 */
export function callApi(namespaceObj, methodName, ...args) {
  if (!namespaceObj || typeof namespaceObj[methodName] !== "function") {
    return Promise.reject(new Error(`Extension API unavailable: ${methodName}`));
  }

  // Firefox `browser.*` APIs natively return Promises.
  if (rawBrowser && isFirefox) {
    try {
      return Promise.resolve(namespaceObj[methodName](...args));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  // Chrome MV3 APIs support Promises on most methods, but debugger/some methods
  // behave more consistently across versions with callback fallback.
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    try {
      const maybePromise = namespaceObj[methodName](...args, (result) => {
        const lastErr = rootApi?.runtime?.lastError;
        if (lastErr) {
          finish(new Error(lastErr.message || String(lastErr)));
        } else {
          finish(null, result);
        }
      });
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(
          (val) => finish(null, val),
          (err) => finish(err),
        );
      }
    } catch (err) {
      // Fallback for methods that reject extra callback argument
      try {
        const p = namespaceObj[methodName](...args);
        Promise.resolve(p).then(
          (val) => finish(null, val),
          (e) => finish(e),
        );
      } catch (innerErr) {
        finish(innerErr || err);
      }
    }
  });
}

export function getExtensionVersion() {
  try {
    return rootApi?.runtime?.getManifest?.()?.version || "0.1.0";
  } catch {
    return "0.1.0";
  }
}

export function getExtensionUrl(path) {
  if (rootApi?.runtime?.getURL) {
    return rootApi.runtime.getURL(path);
  }
  return path;
}

export async function getActiveTab() {
  const tabs = await callApi(rootApi.tabs, "query", { active: true, currentWindow: true });
  return Array.isArray(tabs) && tabs.length > 0 ? tabs[0] : null;
}

export async function getAllHttpTabs() {
  const tabs = await callApi(rootApi.tabs, "query", {});
  if (!Array.isArray(tabs)) return [];
  return tabs.filter(
    (t) => t && t.id != null && typeof t.url === "string" && (t.url.startsWith("http://") || t.url.startsWith("https://")),
  );
}

export async function getTab(tabId) {
  return callApi(rootApi.tabs, "get", tabId);
}

export async function openExtensionPage(path) {
  const url = getExtensionUrl(path);
  return callApi(rootApi.tabs, "create", { url });
}

export async function storageGet(keys) {
  return callApi(rootApi.storage.local, "get", keys);
}

export async function storageSet(items) {
  return callApi(rootApi.storage.local, "set", items);
}

export async function sendRuntimeMessage(message) {
  return callApi(rootApi.runtime, "sendMessage", message);
}

export async function sendTabMessage(tabId, message) {
  return callApi(rootApi.tabs, "sendMessage", tabId, message);
}

export async function setBadge(text, color = "#e67c99") {
  if (!rootApi?.action) return;
  try {
    await callApi(rootApi.action, "setBadgeText", { text: String(text || "") });
    if (color && typeof rootApi.action.setBadgeBackgroundColor === "function") {
      await callApi(rootApi.action, "setBadgeBackgroundColor", { color });
    }
    if (typeof rootApi.action.setBadgeTextColor === "function") {
      await callApi(rootApi.action, "setBadgeTextColor", { color: "#fff1e3" });
    }
  } catch {
    // Non-fatal badge update failure
  }
}

/**
 * Request host permissions for all http/https websites (required for multi-site recording,
 * especially in Firefox MV3 where host_permissions are optional until granted).
 */
export async function ensureAllSitesPermission() {
  if (!rootApi?.permissions?.contains || !rootApi?.permissions?.request) {
    return true;
  }
  const allWeb = ["http://*/*", "https://*/*"];
  try {
    const hasAll = await callApi(rootApi.permissions, "contains", { origins: allWeb }).catch(() => false);
    if (hasAll) return true;
    return await callApi(rootApi.permissions, "request", { origins: allWeb }).catch(() => false);
  } catch {
    return false;
  }
}

/**
 * Request optional/host origin permissions during a user gesture (especially important in Firefox MV3).
 */
export async function ensureOriginPermission(url) {
  if (!rootApi?.permissions?.contains || !rootApi?.permissions?.request) {
    return true;
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const originPattern = `${parsed.protocol}//${parsed.hostname}/*`;
    const allWeb = ["http://*/*", "https://*/*"];
    const hasAll = await callApi(rootApi.permissions, "contains", { origins: allWeb }).catch(() => false);
    if (hasAll) return true;
    const hasOrigin = await callApi(rootApi.permissions, "contains", { origins: [originPattern] }).catch(() => false);
    if (hasOrigin) return true;
    const grantedAll = await callApi(rootApi.permissions, "request", { origins: allWeb }).catch(() => false);
    if (grantedAll) return true;
    return await callApi(rootApi.permissions, "request", { origins: [originPattern] }).catch(() => false);
  } catch {
    return false;
  }
}

/**
 * Encode Uint8Array to base64 without blowing the JS call stack on multi-MB traces.
 */
export function uint8ToBase64(bytes) {
  const chunkSize = 0x8000;
  const parts = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(""));
}

/**
 * Download raw bytes or text reliably in both window contexts (popup/review)
 * and MV3 service workers (where URL.createObjectURL is unavailable).
 */
export async function downloadFile(data, filename, mimeType = "application/octet-stream", saveAs = false) {
  const bytes =
    data instanceof Uint8Array
      ? data
      : typeof data === "string"
        ? new TextEncoder().encode(data)
        : new Uint8Array(data);

  const canObjectUrl =
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function" &&
    typeof Blob !== "undefined" &&
    typeof document !== "undefined";

  if (canObjectUrl) {
    const blob = new Blob([bytes], { type: mimeType });
    const objectUrl = URL.createObjectURL(blob);
    try {
      if (rootApi?.downloads?.download) {
        const downloadId = await callApi(rootApi.downloads, "download", {
          url: objectUrl,
          filename,
          saveAs,
        });
        setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
        return { ok: true, downloadId, filename };
      }
      // Fallback anchor download in window context
      const a = document.createElement("a");
      a.href = objectUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
      return { ok: true, filename };
    } catch (err) {
      URL.revokeObjectURL(objectUrl);
      throw err;
    }
  }

  // Service worker path: use data URL with downloads API
  if (!rootApi?.downloads?.download) {
    throw new Error("downloads API is not available in this context");
  }
  const dataUrl = `data:${mimeType};base64,${uint8ToBase64(bytes)}`;
  const downloadId = await callApi(rootApi.downloads, "download", {
    url: dataUrl,
    filename,
    saveAs,
  });
  return { ok: true, downloadId, filename };
}
