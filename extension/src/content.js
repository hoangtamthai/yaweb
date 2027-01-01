/**
 * yaweb Flow Recorder — Content Script (Isolated World).
 *
 * Captures:
 *   1. Full DOM accessibility & form snapshots matching yaweb's recorder.blood schema
 *   2. Semantic user interactions (click, fill, select, press, submit, SPA goto)
 *      with yaweb-compatible locators (testid, label, placeholder, role, css, text)
 *   3. Forwarded page_hook.js network requests correlated with the triggering user step
 *   4. Optional Shadow-DOM floating recording HUD & "Verify Element" selector picker
 */
(() => {
  if (window.__YAWEB_CONTENT_INSTALLED__) {
    return;
  }
  window.__YAWEB_CONTENT_INSTALLED__ = true;

  const runtimeApi = typeof browser !== "undefined" ? browser : chrome;
  const HUD_HOST_ID = "yaweb-recorder-hud-host";
  const OVERLAY_ID = "yaweb-verify-picker-overlay";

  const state = {
    active: false,
    paused: false,
    multiSite: false,
    showHud: true,
    verifyPickMode: false,
    startedAtMs: Date.now(),
    stats: { requests: 0, apiRequests: 0, interactions: 0, forms: 0, verifyHints: 0, sites: 1 },
    lastStepId: null,
    lastStepAtMs: 0,
    lastUrl: window.location.href,
    snapshotTimer: null,
  };

  let hudRoot = null;
  let hudHost = null;
  let hudTickTimer = null;
  let pickerOverlay = null;
  let pickerLabel = null;

  function sendBg(message) {
    try {
      const p = runtimeApi.runtime.sendMessage(message);
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch {
      // Extension context may be invalidated on reload
    }
  }

  function syncPageHookState() {
    try {
      window.postMessage(
        { __yawebControl: true, active: state.active && !state.paused },
        "*",
      );
    } catch {
      // ignore
    }
  }

  function isInsideHud(el) {
    if (!el) return false;
    if (el.id === HUD_HOST_ID || el.id === OVERLAY_ID) return true;
    const root = el.getRootNode?.();
    if (root && root.host && root.host.id === HUD_HOST_ID) return true;
    return Boolean(el.closest?.(`#${HUD_HOST_ID}, #${OVERLAY_ID}`));
  }

  function cssEscape(str) {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      return CSS.escape(str);
    }
    return String(str).replace(/([^a-zA-Z0-9_-])/g, "\\$1");
  }

  function looksDynamicId(id) {
    if (!id) return true;
    if (id.length > 36) return true;
    // Detect UUIDs, random hashes, or React/Angular generated IDs like :r1:, ember1234
    if (/^[0-9a-f]{8,}$/i.test(id)) return true;
    if (/[0-9a-f]{8}-[0-9a-f]{4}/i.test(id)) return true;
    if (/^:r[0-9a-z]+:$/i.test(id)) return true;
    if (/\d{5,}/.test(id)) return true;
    return false;
  }

  function isUniqueSelector(selector) {
    try {
      return document.querySelectorAll(selector).length === 1;
    } catch {
      return false;
    }
  }

  function buildUniqueCssSelector(el) {
    if (!el || el.nodeType !== 1) return "";
    const tag = el.tagName.toLowerCase();

    const testId = el.getAttribute("data-testid") || el.getAttribute("data-test-id") || el.getAttribute("data-cy");
    if (testId) {
      const attr = el.hasAttribute("data-testid")
        ? "data-testid"
        : el.hasAttribute("data-test-id")
          ? "data-test-id"
          : "data-cy";
      const sel = `[${attr}="${testId.replace(/"/g, '\\"')}"]`;
      if (isUniqueSelector(sel)) return sel;
    }

    if (el.id && !looksDynamicId(el.id)) {
      const sel = `#${cssEscape(el.id)}`;
      if (isUniqueSelector(sel)) return sel;
    }

    const name = el.getAttribute("name");
    if (name) {
      const sel = `${tag}[name="${name.replace(/"/g, '\\"')}"]`;
      if (isUniqueSelector(sel)) return sel;
    }

    const ariaLabel = el.getAttribute("aria-label");
    if (ariaLabel && ariaLabel.length <= 64) {
      const sel = `${tag}[aria-label="${ariaLabel.replace(/"/g, '\\"')}"]`;
      if (isUniqueSelector(sel)) return sel;
    }

    // Build minimal ancestor path
    const segments = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && cur !== document.body && depth < 5) {
      const curTag = cur.tagName.toLowerCase();
      if (cur.id && !looksDynamicId(cur.id)) {
        segments.unshift(`#${cssEscape(cur.id)}`);
        const candidate = segments.join(" > ");
        if (isUniqueSelector(candidate)) return candidate;
        break;
      }

      let part = curTag;
      const parent = cur.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (siblings.length > 1) {
          const idx = siblings.indexOf(cur) + 1;
          part = `${curTag}:nth-of-type(${idx})`;
        }
      }
      segments.unshift(part);
      const candidate = segments.join(" > ");
      if (isUniqueSelector(candidate)) return candidate;
      cur = parent;
      depth += 1;
    }

    return segments.join(" > ") || tag;
  }

  function findLabelText(el) {
    if (!el || el.nodeType !== 1) return null;
    if (el.id) {
      try {
        const lbl = document.querySelector(`label[for="${cssEscape(el.id)}"]`);
        if (lbl && lbl.textContent) {
          const txt = lbl.textContent.trim().replace(/\s+/g, " ");
          if (txt) return txt.slice(0, 120);
        }
      } catch {
        // ignore invalid selector
      }
    }
    const parentLabel = el.closest?.("label");
    if (parentLabel && parentLabel.textContent) {
      const txt = parentLabel.textContent.trim().replace(/\s+/g, " ");
      if (txt) return txt.slice(0, 120);
    }
    const ariaLabel = el.getAttribute?.("aria-label");
    if (ariaLabel && ariaLabel.trim()) return ariaLabel.trim().slice(0, 120);
    const labelledBy = el.getAttribute?.("aria-labelledby");
    if (labelledBy) {
      const parts = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent?.trim())
        .filter(Boolean);
      if (parts.length > 0) return parts.join(" ").slice(0, 120);
    }
    return null;
  }

  /**
   * Generate yaweb-compatible semantic locator + fallback locators.
   * Matches `src/lib/manifest_schema.blood` (`validate_locator_value`).
   */
  function buildLocators(el) {
    const candidates = [];
    if (!el || el.nodeType !== 1) {
      return { primary: { strategy: "css", selector: "body" }, fallbacks: [] };
    }

    const tag = el.tagName.toLowerCase();
    const testId = el.getAttribute("data-testid") || el.getAttribute("data-test-id");
    if (testId) {
      candidates.push({ strategy: "testid", testId });
    }

    const isFormControl = tag === "input" || tag === "textarea" || tag === "select";
    const labelText = findLabelText(el);
    if (isFormControl && labelText) {
      candidates.push({ strategy: "label", text: labelText });
    }

    const placeholder = el.getAttribute("placeholder");
    if (isFormControl && placeholder && placeholder.trim()) {
      candidates.push({ strategy: "placeholder", text: placeholder.trim().slice(0, 120) });
    }

    const explicitRole = el.getAttribute("role");
    const inferredRole =
      explicitRole ||
      (tag === "button" || (tag === "input" && (el.type === "submit" || el.type === "button"))
        ? "button"
        : tag === "a" && el.hasAttribute("href")
          ? "link"
          : null);
    const accessibleName = (
      el.getAttribute("aria-label") ||
      (tag === "input" ? el.value : el.textContent) ||
      ""
    )
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 100);

    if (inferredRole && accessibleName) {
      candidates.push({ strategy: "role", role: inferredRole, name: accessibleName });
    }

    const cssSel = buildUniqueCssSelector(el);
    if (cssSel) {
      candidates.push({ strategy: "css", selector: cssSel });
    }

    if (!isFormControl && accessibleName && el.children.length === 0) {
      candidates.push({ strategy: "text", text: accessibleName });
    }

    if (candidates.length === 0) {
      candidates.push({ strategy: "css", selector: tag });
    }

    return {
      primary: candidates[0],
      fallbacks: candidates.slice(1),
    };
  }

  function computeFormKey(form, idx) {
    if (!form) return null;
    const action = form.getAttribute("action") || window.location.pathname;
    const method = (form.getAttribute("method") || "GET").toUpperCase();
    return `${window.location.pathname}|${form.id || `form_${idx}`}|${method}|${action}`;
  }

  /**
   * Capture DOM forms & interactive elements matching `yaweb/src/service/indexer/recorder.blood` 1:1.
   */
  function captureDomSnapshot() {
    const forms = Array.from(document.querySelectorAll("form")).map((form, formIdx) => {
      const fields = [];
      form.querySelectorAll("input, select, textarea").forEach((el) => {
        const tag = el.tagName.toLowerCase();
        const type = tag === "select" ? "select" : tag === "textarea" ? "textarea" : el.type || "text";
        if (type === "submit" || type === "button" || type === "reset") return;
        const name = el.name || el.id || "";
        if (!name) return;

        const labelText = findLabelText(el);
        const testId = el.getAttribute("data-testid") || el.getAttribute("data-test-id");
        const selector = testId
          ? `[data-testid="${testId}"]`
          : el.id && !looksDynamicId(el.id)
            ? `#${cssEscape(el.id)}`
            : `${tag}[name="${name.replace(/"/g, '\\"')}"]`;

        const isPass = type === "password";
        const f = {
          name,
          type,
          label: labelText,
          placeholder: el.getAttribute("placeholder"),
          required: el.hasAttribute("required") || el.getAttribute("aria-required") === "true",
          value: isPass ? (el.value ? "[REDACTED]" : "") : el.value || "",
          selector,
          testId,
        };
        if (tag === "select") {
          f.options = Array.from(el.options)
            .map((o) => o.value)
            .filter(Boolean);
        }
        fields.push(f);
      });

      const submitBtn = form.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
      const submitTestId = submitBtn ? submitBtn.getAttribute("data-testid") : null;
      const submitSelector = submitBtn
        ? submitTestId
          ? `[data-testid="${submitTestId}"]`
          : submitBtn.id && !looksDynamicId(submitBtn.id)
            ? `#${cssEscape(submitBtn.id)}`
            : `form:nth-of-type(${formIdx + 1}) button`
        : null;

      return {
        id: form.id || null,
        formKey: computeFormKey(form, formIdx),
        action: form.getAttribute("action") || window.location.pathname,
        method: (form.getAttribute("method") || "GET").toUpperCase(),
        submitText: submitBtn
          ? (submitBtn.textContent || submitBtn.getAttribute("value") || "").trim().slice(0, 100) || null
          : null,
        submitSelector,
        fields,
      };
    });

    const interactiveElements = Array.from(
      document.querySelectorAll('button, a[href], [role="button"], input[type="submit"]'),
    )
      .filter((el) => !isInsideHud(el))
      .slice(0, 120)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute("role"),
        name: (el.getAttribute("aria-label") || el.textContent || el.getAttribute("value") || "")
          .trim()
          .replace(/\s+/g, " ")
          .slice(0, 120),
        testId: el.getAttribute("data-testid") || el.getAttribute("data-test-id"),
        href: el.getAttribute("href"),
        selector: buildUniqueCssSelector(el),
      }))
      .filter((x) => x.name.length > 0 || x.testId !== null);

    const headings = Array.from(document.querySelectorAll("h1, h2, h3"))
      .filter((h) => !isInsideHud(h))
      .slice(0, 12)
      .map((h) => (h.textContent || "").trim().replace(/\s+/g, " "))
      .filter(Boolean);

    return {
      url: window.location.href,
      site: window.location.hostname.toLowerCase(),
      title: document.title || "",
      capturedAt: new Date().toISOString(),
      headings,
      forms,
      interactiveElements,
    };
  }

  function scheduleSnapshot(delayMs = 350) {
    if (!state.active || state.paused) return;
    if (state.snapshotTimer) clearTimeout(state.snapshotTimer);
    state.snapshotTimer = setTimeout(() => {
      state.snapshotTimer = null;
      if (!state.active || state.paused) return;
      sendBg({
        type: "YAWEB_DOM_SNAPSHOT",
        snapshot: captureDomSnapshot(),
      });
    }, delayMs);
  }

  function isSensitiveInput(el) {
    const type = String(el.type || "").toLowerCase();
    if (type === "password") return true;
    const ac = String(el.getAttribute("autocomplete") || "").toLowerCase();
    if (ac.includes("password") || ac.includes("cc-")) return true;
    const name = `${el.name || ""} ${el.id || ""}`;
    return /(passw|pwd|secret|token|cvv|cvc|card.?num|ssn)/i.test(name);
  }

  function emitInteraction(interaction) {
    const id = `step_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const enriched = {
      id,
      timestamp: Date.now(),
      isoTime: new Date().toISOString(),
      site: window.location.hostname.toLowerCase(),
      pageUrl: window.location.href,
      pageTitle: document.title || "",
      ...interaction,
    };
    state.lastStepId = id;
    state.lastStepAtMs = Date.now();
    sendBg({ type: "YAWEB_INTERACTION", interaction: enriched });
  }

  function findInteractiveTarget(rawTarget) {
    if (!rawTarget || rawTarget.nodeType !== 1) return null;
    const interactive = rawTarget.closest(
      'button, a[href], input, select, textarea, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="switch"], summary, label',
    );
    return interactive || rawTarget;
  }

  // --- DOM Event Listeners (capture phase) ---
  document.addEventListener(
    "click",
    (event) => {
      if (!state.active || state.paused) return;
      if (isInsideHud(event.target)) return;

      // Verify-element picker intercepts clicks cleanly
      if (state.verifyPickMode) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const el = event.target;
        const selector = buildUniqueCssSelector(el);
        const sampleText = (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 120);
        setVerifyPickMode(false);
        sendBg({
          type: "YAWEB_ADD_VERIFY_HINT",
          hint: {
            kind: "dom_selector_visible",
            selector,
            sampleText,
            site: window.location.hostname.toLowerCase(),
            pageUrl: window.location.href,
            description: sampleText ? `Visible: ${sampleText.slice(0, 50)}` : `Visible: ${selector}`,
          },
        });
        return;
      }

      const el = findInteractiveTarget(event.target);
      if (!el || isInsideHud(el)) return;

      const tag = el.tagName.toLowerCase();
      const locators = buildLocators(el);
      const form = el.closest("form");
      const allForms = form ? Array.from(document.querySelectorAll("form")) : [];
      const formKey = form ? computeFormKey(form, allForms.indexOf(form)) : null;

      emitInteraction({
        action: "click",
        tag,
        text: (el.textContent || el.getAttribute("aria-label") || el.value || "")
          .trim()
          .replace(/\s+/g, " ")
          .slice(0, 100),
        href: tag === "a" ? el.getAttribute("href") : null,
        fieldName: el.name || el.id || null,
        formKey,
        locator: locators.primary,
        fallbackLocators: locators.fallbacks,
      });

      // Re-snapshot DOM shortly after click in case modals/results appear
      scheduleSnapshot(500);
    },
    true,
  );

  function handleFieldChange(event) {
    if (!state.active || state.paused || state.verifyPickMode) return;
    const el = event.target;
    if (!el || el.nodeType !== 1 || isInsideHud(el)) return;

    const tag = el.tagName.toLowerCase();
    const isContentEditable = el.isContentEditable && tag !== "input" && tag !== "textarea";
    if (tag !== "input" && tag !== "textarea" && tag !== "select" && !isContentEditable) return;

    const inputType = tag === "select" ? "select" : tag === "textarea" ? "textarea" : el.type || "text";
    if (inputType === "submit" || inputType === "button" || inputType === "reset") return;
    if (inputType === "checkbox" || inputType === "radio") {
      // Captured as click; also emit fill/state if changed programmatically
      return;
    }

    const locators = buildLocators(el);
    const form = el.closest("form");
    const allForms = form ? Array.from(document.querySelectorAll("form")) : [];
    const formKey = form ? computeFormKey(form, allForms.indexOf(form)) : null;
    const sensitive = isSensitiveInput(el);
    const val = isContentEditable ? (el.textContent || "").trim() : el.value ?? "";

    emitInteraction({
      action: tag === "select" ? "select" : "fill",
      tag,
      inputType,
      fieldName: el.name || el.id || null,
      label: findLabelText(el),
      placeholder: el.getAttribute("placeholder"),
      required: el.hasAttribute("required") || el.getAttribute("aria-required") === "true",
      value: sensitive ? "[REDACTED]" : val,
      isSensitive: sensitive,
      formKey,
      locator: locators.primary,
      fallbackLocators: locators.fallbacks,
    });
  }

  document.addEventListener("change", handleFieldChange, true);
  document.addEventListener("input", handleFieldChange, true);

  document.addEventListener(
    "submit",
    (event) => {
      if (!state.active || state.paused) return;
      const form = event.target;
      if (!form || form.tagName?.toLowerCase() !== "form") return;
      const allForms = Array.from(document.querySelectorAll("form"));
      const formIdx = allForms.indexOf(form);
      const formKey = computeFormKey(form, formIdx);
      const submitBtn = form.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
      const locators = buildLocators(submitBtn || form);

      emitInteraction({
        action: "submit",
        tag: "form",
        formKey,
        formAction: form.getAttribute("action") || window.location.pathname,
        formMethod: (form.getAttribute("method") || "GET").toUpperCase(),
        locator: locators.primary,
        fallbackLocators: locators.fallbacks,
      });

      // Capture fresh DOM snapshot immediately before navigation
      sendBg({ type: "YAWEB_DOM_SNAPSHOT", snapshot: captureDomSnapshot() });
    },
    true,
  );

  document.addEventListener(
    "keydown",
    (event) => {
      if (state.verifyPickMode && event.key === "Escape") {
        event.preventDefault();
        setVerifyPickMode(false);
        return;
      }
      if (!state.active || state.paused || state.verifyPickMode) return;
      if (isInsideHud(event.target)) return;
      if (event.key !== "Enter" && event.key !== "Escape") return;

      const el = event.target;
      if (!el || el.nodeType !== 1) return;
      const locators = buildLocators(el);
      emitInteraction({
        action: "press",
        key: event.key,
        tag: el.tagName.toLowerCase(),
        fieldName: el.name || el.id || null,
        locator: locators.primary,
        fallbackLocators: locators.fallbacks,
      });
    },
    true,
  );

  // --- Forward page_hook.js messages to background ---
  window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data || !event.data.__yawebPageHook) return;
    if (!state.active || state.paused) return;

    const { type, payload } = event.data;
    if (type === "network" && payload) {
      const triggeredByStepId =
        state.lastStepId && Date.now() - state.lastStepAtMs < 4000 ? state.lastStepId : null;
      sendBg({
        type: "YAWEB_PAGE_NETWORK",
        entry: {
          ...payload,
          site: window.location.hostname.toLowerCase(),
          triggeredByStepId,
        },
      });
    } else if (type === "spa_nav" && payload?.url && payload.url !== state.lastUrl) {
      state.lastUrl = payload.url;
      emitInteraction({
        action: "goto",
        url: payload.url,
        spa: true,
      });
      scheduleSnapshot(450);
    }
  });

  // --- Verify Element Picker Overlay ---
  function ensurePickerOverlay() {
    if (pickerOverlay) return;
    pickerOverlay = document.createElement("div");
    pickerOverlay.id = OVERLAY_ID;
    Object.assign(pickerOverlay.style, {
      position: "fixed",
      pointerEvents: "none",
      zIndex: "2147483646",
      border: "2px solid #e67c99",
      background: "rgba(230, 124, 153, 0.16)",
      borderRadius: "4px",
      display: "none",
      boxSizing: "border-box",
    });

    pickerLabel = document.createElement("div");
    Object.assign(pickerLabel.style, {
      position: "absolute",
      top: "-24px",
      left: "0",
      background: "#2a2a2a",
      color: "#fff1e3",
      border: "1px solid #e67c99",
      borderRadius: "4px",
      padding: "2px 6px",
      fontSize: "11px",
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      whiteSpace: "nowrap",
      maxWidth: "320px",
      overflow: "hidden",
      textOverflow: "ellipsis",
    });
    pickerOverlay.appendChild(pickerLabel);
    (document.body || document.documentElement).appendChild(pickerOverlay);
  }

  function onPickerMouseMove(event) {
    if (!state.verifyPickMode) return;
    const el = event.target;
    if (!el || el.nodeType !== 1 || isInsideHud(el)) {
      if (pickerOverlay) pickerOverlay.style.display = "none";
      return;
    }
    ensurePickerOverlay();
    const rect = el.getBoundingClientRect();
    pickerOverlay.style.display = "block";
    pickerOverlay.style.left = `${rect.left}px`;
    pickerOverlay.style.top = `${rect.top}px`;
    pickerOverlay.style.width = `${rect.width}px`;
    pickerOverlay.style.height = `${rect.height}px`;
    pickerLabel.textContent = `Verify visible: ${buildUniqueCssSelector(el)}`;
  }

  function setVerifyPickMode(enabled) {
    state.verifyPickMode = Boolean(enabled);
    if (state.verifyPickMode) {
      ensurePickerOverlay();
      document.addEventListener("mousemove", onPickerMouseMove, true);
      document.documentElement.style.cursor = "crosshair";
    } else {
      document.removeEventListener("mousemove", onPickerMouseMove, true);
      document.documentElement.style.cursor = "";
      if (pickerOverlay) pickerOverlay.style.display = "none";
    }
    renderHud();
  }

  // --- Floating Shadow-DOM HUD ---
  function mountHud() {
    if (hudHost || !document.documentElement) return;
    hudHost = document.createElement("div");
    hudHost.id = HUD_HOST_ID;
    Object.assign(hudHost.style, {
      position: "fixed",
      bottom: "16px",
      right: "16px",
      zIndex: "2147483647",
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    });

    hudRoot = hudHost.attachShadow({ mode: "open" });
    hudRoot.innerHTML = `
      <style>
        .pill {
          display: flex;
          align-items: center;
          gap: 8px;
          background: #2a2a2a;
          color: #fff1e3;
          border: 1.5px solid #e67c99;
          border-radius: 999px;
          padding: 6px 10px 6px 12px;
          box-shadow: 0 8px 24px rgba(0,0,0,0.45);
          font-size: 12px;
          line-height: 1;
          user-select: none;
        }
        .pill.paused { border-color: #eab308; }
        .pill.picking { border-color: #38bdf8; }
        .dot {
          width: 8px; height: 8px; border-radius: 50%;
          background: #e67c99;
          animation: yawebPulse 1.4s ease-in-out infinite;
        }
        .pill.paused .dot { background: #eab308; animation: none; }
        @keyframes yawebPulse {
          0%, 100% { opacity: 1; transform: scale(1); }
          50% { opacity: 0.4; transform: scale(1.25); }
        }
        .brand { font-weight: 700; letter-spacing: 0.02em; color: #fff1e3; }
        .multi-tag {
          display: none;
          background: #e67c9930;
          color: #e67c99;
          border: 1px solid #e67c9980;
          border-radius: 999px;
          padding: 2px 6px;
          font-size: 9px;
          font-weight: 700;
          letter-spacing: 0.05em;
        }
        .pill.multi .multi-tag { display: inline-block; }
        .meta { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: #fff1e3aa; }
        .btn {
          background: #393939;
          color: #fff1e3;
          border: 1px solid #fff1e335;
          border-radius: 999px;
          padding: 4px 8px;
          font-size: 11px;
          font-weight: 600;
          cursor: pointer;
          transition: background 0.15s, border-color 0.15s;
        }
        .btn:hover { background: #4a4a4a; border-color: #e67c99; }
        .btn-active { background: #e67c9930; border-color: #e67c99; color: #fff1e3; }
        .btn-stop { background: #e67c99; color: #2a2a2a; border-color: #e67c99; }
        .btn-stop:hover { background: #f095ae; }
      </style>
      <div class="pill" id="pill">
        <span class="dot"></span>
        <span class="brand">yaweb</span>
        <span class="multi-tag">MULTI</span>
        <span class="meta" id="timer">00:00</span>
        <span class="meta" id="counts">0 req · 0 steps</span>
        <button class="btn" id="btnVerify" title="Click any page element to add a dom_selector_visible verify rule">Verify</button>
        <button class="btn" id="btnSnap" title="Capture a fresh DOM & form snapshot now">Snap</button>
        <button class="btn" id="btnPause" title="Pause or resume recording">Pause</button>
        <button class="btn btn-stop" id="btnStop" title="Stop recording and open Flow Review Studio">Stop</button>
      </div>
    `;

    hudRoot.getElementById("btnVerify").addEventListener("click", (e) => {
      e.stopPropagation();
      setVerifyPickMode(!state.verifyPickMode);
    });
    hudRoot.getElementById("btnSnap").addEventListener("click", (e) => {
      e.stopPropagation();
      sendBg({ type: "YAWEB_DOM_SNAPSHOT", snapshot: captureDomSnapshot() });
      const btn = hudRoot.getElementById("btnSnap");
      btn.textContent = "Saved";
      setTimeout(() => {
        if (btn) btn.textContent = "Snap";
      }, 900);
    });
    hudRoot.getElementById("btnPause").addEventListener("click", (e) => {
      e.stopPropagation();
      sendBg({ type: state.paused ? "YAWEB_RESUME_RECORDING" : "YAWEB_PAUSE_RECORDING" });
    });
    hudRoot.getElementById("btnStop").addEventListener("click", (e) => {
      e.stopPropagation();
      sendBg({ type: "YAWEB_STOP_RECORDING", openReview: true });
    });

    (document.body || document.documentElement).appendChild(hudHost);
    if (!hudTickTimer) {
      hudTickTimer = setInterval(renderHud, 1000);
    }
  }

  function unmountHud() {
    if (hudTickTimer) {
      clearInterval(hudTickTimer);
      hudTickTimer = null;
    }
    if (hudHost) {
      hudHost.remove();
      hudHost = null;
      hudRoot = null;
    }
    setVerifyPickMode(false);
  }

  function formatElapsed(ms) {
    const secs = Math.max(0, Math.floor(ms / 1000));
    const m = String(Math.floor(secs / 60)).padStart(2, "0");
    const s = String(secs % 60).padStart(2, "0");
    return `${m}:${s}`;
  }

  function renderHud() {
    if (!state.active || !state.showHud) {
      unmountHud();
      return;
    }
    mountHud();
    if (!hudRoot) return;

    const pill = hudRoot.getElementById("pill");
    pill.classList.toggle("paused", state.paused);
    pill.classList.toggle("picking", state.verifyPickMode);
    pill.classList.toggle("multi", state.multiSite);

    hudRoot.getElementById("timer").textContent = formatElapsed(Date.now() - state.startedAtMs);
    const siteCount = state.stats.sites || 0;
    const siteSuffix = state.multiSite || siteCount > 1 ? ` · ${siteCount} site${siteCount === 1 ? "" : "s"}` : "";
    hudRoot.getElementById("counts").textContent =
      `${state.stats.requests || 0} req · ${state.stats.interactions || 0} steps${siteSuffix}`;

    const btnVerify = hudRoot.getElementById("btnVerify");
    btnVerify.classList.toggle("btn-active", state.verifyPickMode);
    btnVerify.textContent = state.verifyPickMode ? "Picking…" : "Verify";

    const btnPause = hudRoot.getElementById("btnPause");
    btnPause.textContent = state.paused ? "Resume" : "Pause";
  }

  // --- Messages from Background / Popup ---
  runtimeApi.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== "string") return false;

    if (msg.type === "YAWEB_SET_STATE") {
      const wasActive = state.active;
      state.active = Boolean(msg.active);
      state.paused = Boolean(msg.paused);
      if (typeof msg.multiSite === "boolean") state.multiSite = msg.multiSite;
      if (typeof msg.showHud === "boolean") state.showHud = msg.showHud;
      if (msg.startedAtMs) state.startedAtMs = msg.startedAtMs;
      if (msg.stats) state.stats = { ...state.stats, ...msg.stats };
      syncPageHookState();
      renderHud();

      if (state.active && !wasActive) {
        // Send an immediate initial DOM snapshot on activation
        sendBg({ type: "YAWEB_DOM_SNAPSHOT", snapshot: captureDomSnapshot() });
      }
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === "YAWEB_CAPTURE_SNAPSHOT") {
      sendResponse({ ok: true, snapshot: captureDomSnapshot() });
      return false;
    }

    if (msg.type === "YAWEB_TOGGLE_VERIFY_PICKER") {
      setVerifyPickMode(msg.enabled !== undefined ? Boolean(msg.enabled) : !state.verifyPickMode);
      sendResponse({ ok: true, verifyPickMode: state.verifyPickMode });
      return false;
    }

    return false;
  });

  // Query background on load (handles multi-page navigation reloads seamlessly)
  try {
    const maybePromise = runtimeApi.runtime.sendMessage({ type: "YAWEB_CONTENT_READY", url: window.location.href });
    if (maybePromise && typeof maybePromise.then === "function") {
      maybePromise
        .then((resp) => {
          if (resp?.active) {
            state.active = true;
            state.paused = Boolean(resp.paused);
            state.multiSite = Boolean(resp.multiSite);
            state.showHud = resp.showHud !== false;
            state.startedAtMs = resp.startedAtMs || Date.now();
            if (resp.stats) state.stats = resp.stats;
            syncPageHookState();
            renderHud();
            sendBg({ type: "YAWEB_DOM_SNAPSHOT", snapshot: captureDomSnapshot() });
          }
        })
        .catch(() => {});
    }
  } catch {
    // ignore
  }
})();
