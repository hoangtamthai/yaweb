/**
 * yaweb Flow Recorder — Page MAIN-world network & SPA navigation hook.
 *
 * Captures fetch(), XMLHttpRequest, navigator.sendBeacon(), and History API
 * navigations directly in the page's JavaScript execution context so API request/response
 * payloads are captured even without Chrome DevTools debugger attached, and every request
 * can be correlated with the user's DOM interactions.
 */
(() => {
  if (window.__YAWEB_PAGE_HOOK_INSTALLED__) {
    return;
  }
  window.__YAWEB_PAGE_HOOK_INSTALLED__ = true;
  window.__YAWEB_HOOK_ACTIVE__ = true;

  const MAX_TEXT_CHARS = 512 * 1024;
  const TEXT_MIME_RE = /(json|text\/|xml|javascript|x-www-form-urlencoded|graphql|problem\+json)/i;

  function resolveUrl(raw) {
    try {
      return new URL(String(raw), window.location.href).href;
    } catch {
      return String(raw || "");
    }
  }

  function postToContent(type, payload) {
    if (!window.__YAWEB_HOOK_ACTIVE__) return;
    try {
      window.postMessage(
        {
          __yawebPageHook: true,
          type,
          payload,
        },
        "*",
      );
    } catch {
      // Ignore cross-origin / detached frame postMessage errors
    }
  }

  function headersToList(rawHeaders) {
    const out = [];
    if (!rawHeaders) return out;
    try {
      if (typeof Headers !== "undefined" && rawHeaders instanceof Headers) {
        rawHeaders.forEach((value, name) => out.push({ name, value }));
      } else if (Array.isArray(rawHeaders)) {
        for (const pair of rawHeaders) {
          if (Array.isArray(pair) && pair.length >= 2) {
            out.push({ name: String(pair[0]), value: String(pair[1]) });
          }
        }
      } else if (typeof rawHeaders === "object") {
        for (const [name, value] of Object.entries(rawHeaders)) {
          if (value !== undefined) {
            out.push({ name, value: String(value) });
          }
        }
      }
    } catch {
      // ignore malformed headers
    }
    return out;
  }

  function serializeRequestBody(body, headersList) {
    if (body == null) return null;
    try {
      if (typeof body === "string") {
        const ct = headersList.find((h) => h.name.toLowerCase() === "content-type")?.value || "";
        return {
          mimeType: ct ? ct.split(";")[0].trim() : body.trim().startsWith("{") ? "application/json" : "text/plain",
          text: body.slice(0, MAX_TEXT_CHARS),
        };
      }
      if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
        const params = [];
        body.forEach((value, name) => params.push({ name, value }));
        return {
          mimeType: "application/x-www-form-urlencoded",
          text: body.toString().slice(0, MAX_TEXT_CHARS),
          params,
        };
      }
      if (typeof FormData !== "undefined" && body instanceof FormData) {
        const params = [];
        const sp = new URLSearchParams();
        body.forEach((val, key) => {
          const strVal = typeof val === "string" ? val : `[File:${val?.name || "blob"}]`;
          params.push({ name: key, value: strVal });
          sp.append(key, strVal);
        });
        return {
          mimeType: "application/x-www-form-urlencoded",
          text: sp.toString().slice(0, MAX_TEXT_CHARS),
          params,
        };
      }
      if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
        const bytes = body instanceof ArrayBuffer ? new Uint8Array(body) : new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
        if (bytes.byteLength <= MAX_TEXT_CHARS) {
          const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
          const ct = headersList.find((h) => h.name.toLowerCase() === "content-type")?.value || "text/plain";
          return { mimeType: ct.split(";")[0].trim(), text };
        }
      }
    } catch {
      // ignore unserializable body
    }
    return null;
  }

  // Listen for pause/resume control messages from content script
  window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data || !event.data.__yawebControl) return;
    if (typeof event.data.active === "boolean") {
      window.__YAWEB_HOOK_ACTIVE__ = event.data.active;
    }
  });

  // 1. Hook window.fetch
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = function yawebWrappedFetch(input, init) {
      if (!window.__YAWEB_HOOK_ACTIVE__) {
        return origFetch.apply(this, arguments);
      }

      const startedAtMs = Date.now();
      const startedDateTime = new Date(startedAtMs).toISOString();
      const pageUrl = window.location.href;

      let url = "";
      let method = "GET";
      let reqHeaders = [];
      let postData = null;

      try {
        if (typeof Request !== "undefined" && input instanceof Request) {
          url = resolveUrl(input.url);
          method = (init?.method || input.method || "GET").toUpperCase();
          reqHeaders = headersToList(init?.headers || input.headers);
          if (init && init.body !== undefined) {
            postData = serializeRequestBody(init.body, reqHeaders);
          }
        } else {
          url = resolveUrl(input);
          method = (init?.method || "GET").toUpperCase();
          reqHeaders = headersToList(init?.headers);
          if (init && init.body !== undefined) {
            postData = serializeRequestBody(init.body, reqHeaders);
          }
        }
      } catch {
        // Proceed without interfering with fetch
      }

      // If Request object had a body and init.body wasn't provided, try cloning Request
      let bodyPromise = Promise.resolve(postData);
      if (!postData && typeof Request !== "undefined" && input instanceof Request && method !== "GET" && method !== "HEAD") {
        try {
          const clonedReq = input.clone();
          bodyPromise = clonedReq
            .text()
            .then((txt) => (txt ? serializeRequestBody(txt, reqHeaders) : null))
            .catch(() => null);
        } catch {
          bodyPromise = Promise.resolve(null);
        }
      }

      const fetchPromise = origFetch.apply(this, arguments);

      fetchPromise.then(
        async (response) => {
          try {
            const durationMs = Math.max(0, Date.now() - startedAtMs);
            const respHeaders = headersToList(response.headers);
            const respMime = (response.headers?.get?.("content-type") || "").split(";")[0].trim();
            const resolvedPost = await bodyPromise;

            let responseBody = "";
            let responseSize = 0;

            if (response.type !== "opaque" && (TEXT_MIME_RE.test(respMime) || !respMime)) {
              try {
                const cloned = response.clone();
                const text = await cloned.text();
                responseSize = text.length;
                if (TEXT_MIME_RE.test(respMime) || text.trim().startsWith("{") || text.trim().startsWith("[")) {
                  responseBody = text.slice(0, MAX_TEXT_CHARS);
                }
              } catch {
                // ignore unreadable / streamed body
              }
            }

            postToContent("network", {
              source: "pageHook",
              resourceType: "fetch",
              method,
              url: resolveUrl(response.url || url),
              requestHeaders: reqHeaders,
              postData: resolvedPost,
              status: response.status,
              statusText: response.statusText || "",
              responseHeaders: respHeaders,
              responseMimeType: respMime,
              responseBody,
              responseSize,
              startedAtMs,
              startedDateTime,
              durationMs,
              pageUrl,
            });
          } catch {
            // Never disrupt page code
          }
        },
        async () => {
          try {
            const resolvedPost = await bodyPromise;
            postToContent("network", {
              source: "pageHook",
              resourceType: "fetch",
              method,
              url,
              requestHeaders: reqHeaders,
              postData: resolvedPost,
              status: 0,
              statusText: "NetworkError",
              responseHeaders: [],
              responseMimeType: "",
              responseBody: "",
              responseSize: 0,
              startedAtMs,
              startedDateTime,
              durationMs: Math.max(0, Date.now() - startedAtMs),
              pageUrl,
            });
          } catch {
            // ignore
          }
        },
      );

      return fetchPromise;
    };
  }

  // 2. Hook XMLHttpRequest
  const origOpen = XMLHttpRequest.prototype.open;
  const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function yawebXhrOpen(method, url) {
    this.__yawebXhr = {
      method: String(method || "GET").toUpperCase(),
      url: resolveUrl(url),
      headers: [],
      pageUrl: window.location.href,
    };
    return origOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.setRequestHeader = function yawebXhrSetHeader(name, value) {
    if (this.__yawebXhr) {
      this.__yawebXhr.headers.push({ name: String(name), value: String(value) });
    }
    return origSetHeader.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function yawebXhrSend(body) {
    const meta = this.__yawebXhr;
    if (meta && window.__YAWEB_HOOK_ACTIVE__) {
      const startedAtMs = Date.now();
      const startedDateTime = new Date(startedAtMs).toISOString();
      const postData = serializeRequestBody(body, meta.headers);

      this.addEventListener(
        "loadend",
        () => {
          try {
            const rawRespHeaders = this.getAllResponseHeaders() || "";
            const respHeaders = rawRespHeaders
              .trim()
              .split(/\r?\n/)
              .filter(Boolean)
              .map((line) => {
                const idx = line.indexOf(":");
                if (idx < 0) return null;
                return { name: line.slice(0, idx).trim(), value: line.slice(idx + 1).trim() };
              })
              .filter(Boolean);
            const respMime = (
              respHeaders.find((h) => h.name.toLowerCase() === "content-type")?.value || ""
            )
              .split(";")[0]
              .trim();

            let responseBody = "";
            let responseSize = 0;
            if (this.responseType === "" || this.responseType === "text") {
              const txt = String(this.responseText || "");
              responseSize = txt.length;
              if (TEXT_MIME_RE.test(respMime) || txt.trim().startsWith("{") || txt.trim().startsWith("[")) {
                responseBody = txt.slice(0, MAX_TEXT_CHARS);
              }
            } else if (this.responseType === "json" && this.response != null) {
              const txt = JSON.stringify(this.response);
              responseSize = txt.length;
              responseBody = txt.slice(0, MAX_TEXT_CHARS);
            }

            postToContent("network", {
              source: "pageHook",
              resourceType: "xhr",
              method: meta.method,
              url: resolveUrl(this.responseURL || meta.url),
              requestHeaders: meta.headers,
              postData,
              status: this.status,
              statusText: this.statusText || "",
              responseHeaders: respHeaders,
              responseMimeType: respMime,
              responseBody,
              responseSize,
              startedAtMs,
              startedDateTime,
              durationMs: Math.max(0, Date.now() - startedAtMs),
              pageUrl: meta.pageUrl,
            });
          } catch {
            // ignore
          }
        },
        { once: true },
      );
    }
    return origSend.apply(this, arguments);
  };

  // 3. Hook navigator.sendBeacon
  if (typeof navigator.sendBeacon === "function") {
    const origBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function yawebSendBeacon(url, data) {
      if (window.__YAWEB_HOOK_ACTIVE__) {
        try {
          const startedAtMs = Date.now();
          postToContent("network", {
            source: "pageHook",
            resourceType: "beacon",
            method: "POST",
            url: resolveUrl(url),
            requestHeaders: [],
            postData: serializeRequestBody(data, []),
            status: 204,
            statusText: "Beacon",
            responseHeaders: [],
            responseMimeType: "",
            responseBody: "",
            responseSize: 0,
            startedAtMs,
            startedDateTime: new Date(startedAtMs).toISOString(),
            durationMs: 0,
            pageUrl: window.location.href,
          });
        } catch {
          // ignore
        }
      }
      return origBeacon(url, data);
    };
  }

  // 4. Hook History API for SPA navigation tracking
  function emitSpaNav() {
    postToContent("spa_nav", {
      url: window.location.href,
      title: document.title || "",
      timestamp: Date.now(),
    });
  }

  const origPushState = history.pushState;
  const origReplaceState = history.replaceState;
  history.pushState = function yawebPushState() {
    const res = origPushState.apply(this, arguments);
    setTimeout(emitSpaNav, 30);
    return res;
  };
  history.replaceState = function yawebReplaceState() {
    const res = origReplaceState.apply(this, arguments);
    setTimeout(emitSpaNav, 30);
    return res;
  };
  window.addEventListener("popstate", () => setTimeout(emitSpaNav, 30));
  window.addEventListener("hashchange", () => setTimeout(emitSpaNav, 30));
})();
