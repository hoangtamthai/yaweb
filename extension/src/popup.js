import {
  browserKind,
  ensureAllSitesPermission,
  ensureOriginPermission,
  getActiveTab,
  hasDebugger,
  sendRuntimeMessage,
} from "./lib/browser_api.js";
import { extractHostname } from "./lib/flow_normalizer.js";

const els = {
  browserTag: document.getElementById("browserTag"),
  multiPill: document.getElementById("multiPill"),
  statusPill: document.getElementById("statusPill"),
  optMultiSite: document.getElementById("optMultiSite"),
  siteInput: document.getElementById("siteInput"),
  actionInput: document.getElementById("actionInput"),
  controlsIdle: document.getElementById("controlsIdle"),
  controlsActive: document.getElementById("controlsActive"),
  btnStart: document.getElementById("btnStart"),
  btnPause: document.getElementById("btnPause"),
  btnVerifyPick: document.getElementById("btnVerifyPick"),
  btnStop: document.getElementById("btnStop"),
  btnExportZip: document.getElementById("btnExportZip"),
  btnExportHar: document.getElementById("btnExportHar"),
  btnCompile: document.getElementById("btnCompile"),
  btnOpenReview: document.getElementById("btnOpenReview"),
  btnClear: document.getElementById("btnClear"),
  captureModeHint: document.getElementById("captureModeHint"),
  statRequests: document.getElementById("statRequests"),
  statApi: document.getElementById("statApi"),
  statSteps: document.getElementById("statSteps"),
  statForms: document.getElementById("statForms"),
  statPages: document.getElementById("statPages"),
  statSites: document.getElementById("statSites"),
  capturedSitesBar: document.getElementById("capturedSitesBar"),
  feedbackBox: document.getElementById("feedbackBox"),
  serverUrlInput: document.getElementById("serverUrlInput"),
  serverDot: document.getElementById("serverDot"),
  serverStatus: document.getElementById("serverStatus"),
  optRedact: document.getElementById("optRedact"),
  optStatic: document.getElementById("optStatic"),
  optCdp: document.getElementById("optCdp"),
  cdpRow: document.getElementById("cdpRow"),
  optHud: document.getElementById("optHud"),
  optCompileAll: document.getElementById("optCompileAll"),
};

let currentState = null;
let pollTimer = null;

function showFeedback(text, kind = "ok") {
  els.feedbackBox.textContent = text;
  els.feedbackBox.className = `feedback ${kind}`;
}

function hideFeedback() {
  els.feedbackBox.className = "feedback hidden";
}

function renderState(state, activeTab) {
  currentState = state;
  els.browserTag.textContent = state.browser === "firefox" ? "Firefox" : "Chrome";
  if (!hasDebugger) {
    els.cdpRow.classList.add("hidden");
  }

  const sess = state.session;
  const s = state.settings || {};

  if (document.activeElement !== els.serverUrlInput) {
    els.serverUrlInput.value = s.serverUrl || "http://localhost:55915";
  }
  els.optRedact.checked = s.redactSecrets !== false;
  els.optStatic.checked = s.excludeStaticAssets !== false;
  els.optCdp.checked = s.useCdpInChrome !== false;
  els.optHud.checked = s.showHud !== false;
  els.optCompileAll.checked = Boolean(s.compileAll);

  const status = sess?.status || "idle";
  const isActive = status === "recording" || status === "paused";
  const hasSession = Boolean(sess);
  const isMultiSite = isActive ? Boolean(sess?.multiSite) : Boolean(s.multiSite);

  els.optMultiSite.checked = isMultiSite;
  els.multiPill.classList.toggle("hidden", !isMultiSite && !(sess?.sites?.length > 1));

  els.statusPill.className = `status-pill status-${status}`;
  els.statusPill.textContent =
    status === "recording" ? "REC" : status === "paused" ? "PAUSED" : status === "stopped" ? "READY" : "IDLE";

  els.controlsIdle.classList.toggle("hidden", isActive);
  els.controlsActive.classList.toggle("hidden", !isActive);
  els.btnPause.textContent = status === "paused" ? "Resume" : "Pause";
  els.siteInput.placeholder = isMultiSite ? "all sites (auto)" : "example.com";

  if (sess) {
    if (document.activeElement !== els.siteInput && !els.siteInput.value) {
      els.siteInput.value = sess.site || "";
    }
    if (document.activeElement !== els.actionInput && !els.actionInput.value && sess.actionName) {
      els.actionInput.value = sess.actionName;
    }
    const siteList = Array.isArray(sess.sites) ? sess.sites : [];
    const scopeLabel = sess.multiSite
      ? `Multi-site (${siteList.length || 1} site${siteList.length === 1 ? "" : "s"})`
      : sess.site;
    els.captureModeHint.textContent = isActive
      ? `${scopeLabel} · ${sess.captureMode} · ${sess.endUrl || sess.startUrl || "waiting for tab…"}`
      : `Captured ${scopeLabel} (${sess.captureMode})`;

    if (siteList.length > 1 || (sess.multiSite && siteList.length > 0)) {
      els.capturedSitesBar.classList.remove("hidden");
      els.capturedSitesBar.innerHTML = "";
      for (const item of siteList.slice(0, 6)) {
        const chip = document.createElement("span");
        chip.className = "site-chip";
        const b = document.createElement("b");
        b.textContent = item.site;
        chip.appendChild(b);
        chip.appendChild(document.createTextNode(` · ${item.requests}r/${item.interactions}s`));
        els.capturedSitesBar.appendChild(chip);
      }
      if (siteList.length > 6) {
        const more = document.createElement("span");
        more.className = "site-chip";
        more.textContent = `+${siteList.length - 6} more`;
        els.capturedSitesBar.appendChild(more);
      }
    } else {
      els.capturedSitesBar.classList.add("hidden");
    }
  } else {
    els.capturedSitesBar.classList.add("hidden");
    if (activeTab?.url && document.activeElement !== els.siteInput && !els.siteInput.value) {
      els.siteInput.value = extractHostname(activeTab.url);
    }
    els.captureModeHint.textContent = isMultiSite
      ? "Multi-site mode: captures all open & newly navigated http(s) tabs"
      : browserKind === "firefox"
        ? "Firefox native response-stream + DOM flow recorder"
        : "Chrome CDP + DOM flow recorder (HAR 1.2 + trace.zip)";
  }

  const stats = sess?.stats || { requests: 0, apiRequests: 0, interactions: 0, forms: 0, pages: 0, sites: 0 };
  els.statRequests.textContent = String(stats.requests || 0);
  els.statApi.textContent = String(stats.apiRequests || 0);
  els.statSteps.textContent = String(stats.interactions || 0);
  els.statForms.textContent = String(stats.forms || 0);
  els.statPages.textContent = String(stats.pages || 0);
  els.statSites.textContent = String(stats.sites || 0);

  const canExport = hasSession && (stats.requests > 0 || stats.interactions > 0 || stats.pages > 0);
  els.btnExportZip.disabled = !canExport;
  els.btnExportHar.disabled = !canExport;
  els.btnCompile.disabled = !canExport;
  els.btnCompile.textContent =
    hasSession && (sess?.sites?.length || 0) > 1
      ? `Compile ${sess.sites.length} Sites`
      : "Compile to yaweb";
  els.btnOpenReview.disabled = !hasSession;
}

async function refreshServerHealth(url) {
  els.serverStatus.textContent = "Checking…";
  els.serverDot.className = "dot";
  try {
    const resp = await sendRuntimeMessage({ type: "YAWEB_CHECK_SERVER", serverUrl: url });
    if (resp?.ok && resp.status === "ok") {
      els.serverDot.className = "dot online";
      els.serverStatus.textContent = `Online (${resp.sqlite?.publishedManifests ?? 0} actions)`;
    } else {
      throw new Error(resp?.error || "Offline");
    }
  } catch {
    els.serverDot.className = "dot offline";
    els.serverStatus.textContent = "Offline";
  }
}

async function refreshState() {
  const [state, tab] = await Promise.all([
    sendRuntimeMessage({ type: "YAWEB_GET_STATE" }),
    getActiveTab().catch(() => null),
  ]);
  if (state?.ok) {
    renderState(state, tab);
  }
}

async function persistSettings() {
  const updated = {
    serverUrl: els.serverUrlInput.value.trim() || "http://localhost:55915",
    redactSecrets: els.optRedact.checked,
    excludeStaticAssets: els.optStatic.checked,
    useCdpInChrome: els.optCdp.checked,
    showHud: els.optHud.checked,
    compileAll: els.optCompileAll.checked,
    multiSite: els.optMultiSite.checked,
  };
  const resp = await sendRuntimeMessage({ type: "YAWEB_UPDATE_SETTINGS", settings: updated });
  if (resp?.ok) renderState(resp, null);
  refreshServerHealth(updated.serverUrl);
}

// --- Event Handlers ---
els.optMultiSite.addEventListener("change", async () => {
  hideFeedback();
  const enabled = els.optMultiSite.checked;
  if (enabled) {
    // Request all-sites host permissions inside user gesture (critical for Firefox MV3)
    const granted = await ensureAllSitesPermission();
    if (!granted) {
      els.optMultiSite.checked = false;
      showFeedback("Host permission for http/https sites is required for multi-site capture.", "err");
      return;
    }
  }
  const resp = await sendRuntimeMessage({ type: "YAWEB_SET_MULTI_SITE", enabled });
  if (resp?.ok) {
    renderState(resp, null);
    if (resp.session?.status === "recording") {
      showFeedback(
        enabled
          ? "Multi-site enabled: now capturing across all http/https tabs & domains."
          : "Single-site mode: locked recording back to the active tab.",
        "ok",
      );
    }
  }
});

els.btnStart.addEventListener("click", async () => {
  hideFeedback();
  try {
    const tab = await getActiveTab();
    const multiSite = els.optMultiSite.checked;
    const isWebTab = Boolean(tab?.url && (tab.url.startsWith("http://") || tab.url.startsWith("https://")));
    if (!multiSite && !isWebTab) {
      showFeedback("Open an http:// or https:// website tab to record, or enable Multi-Site mode.", "err");
      return;
    }

    // Request host permissions inside user gesture (critical for Firefox MV3)
    if (multiSite) {
      await ensureAllSitesPermission();
    } else if (isWebTab) {
      await ensureOriginPermission(tab.url);
    }

    const resp = await sendRuntimeMessage({
      type: "YAWEB_START_RECORDING",
      options: {
        tabId: tab?.id,
        multiSite,
        site: els.siteInput.value.trim() || (isWebTab ? extractHostname(tab.url) : ""),
        actionName: els.actionInput.value.trim(),
      },
    });
    if (!resp?.ok) throw new Error(resp?.error || "Failed to start recording");
    renderState(resp, tab);
    showFeedback(
      multiSite
        ? "Multi-site recording started! Browse across sites & tabs, then click Stop & Review."
        : "Recording started! Interact with the page, then click Stop & Review.",
      "ok",
    );
  } catch (err) {
    showFeedback(err?.message || String(err), "err");
  }
});

els.btnPause.addEventListener("click", async () => {
  const isPaused = currentState?.session?.status === "paused";
  const resp = await sendRuntimeMessage({
    type: isPaused ? "YAWEB_RESUME_RECORDING" : "YAWEB_PAUSE_RECORDING",
  });
  if (resp?.ok) renderState(resp, null);
});

els.btnVerifyPick.addEventListener("click", async () => {
  await sendRuntimeMessage({ type: "YAWEB_TOGGLE_VERIFY_PICKER", enabled: true });
  window.close();
});

els.btnStop.addEventListener("click", async () => {
  const resp = await sendRuntimeMessage({ type: "YAWEB_STOP_RECORDING", openReview: true });
  if (resp?.ok) {
    renderState(resp, null);
    window.close();
  }
});

els.btnExportZip.addEventListener("click", async () => {
  hideFeedback();
  try {
    const resp = await sendRuntimeMessage({
      type: "YAWEB_EXPORT_ZIP",
      options: {
        site: els.siteInput.value.trim(),
        actionName: els.actionInput.value.trim(),
      },
    });
    if (!resp?.ok) throw new Error(resp?.error || "Export failed");
    showFeedback(`Saved ${resp.filename} — run: yaweb compile ${resp.filename}`, "ok");
  } catch (err) {
    showFeedback(err?.message || String(err), "err");
  }
});

els.btnExportHar.addEventListener("click", async () => {
  hideFeedback();
  try {
    const resp = await sendRuntimeMessage({
      type: "YAWEB_EXPORT_HAR",
      options: {
        site: els.siteInput.value.trim(),
        actionName: els.actionInput.value.trim(),
      },
    });
    if (!resp?.ok) throw new Error(resp?.error || "HAR export failed");
    showFeedback(`Saved ${resp.filename}`, "ok");
  } catch (err) {
    showFeedback(err?.message || String(err), "err");
  }
});

els.btnCompile.addEventListener("click", async () => {
  hideFeedback();
  els.btnCompile.disabled = true;
  try {
    const isMulti = Boolean(currentState?.session?.multiSite) || (currentState?.session?.sites?.length || 0) > 1;
    const resp = await sendRuntimeMessage({
      type: "YAWEB_COMPILE_TO_SERVER",
      options: {
        site: els.siteInput.value.trim(),
        actionName: els.actionInput.value.trim(),
        serverUrl: els.serverUrlInput.value.trim(),
        compileAll: els.optCompileAll.checked,
        compileAllSites: isMulti,
      },
    });
    if (!resp?.ok) throw new Error(resp?.error || "Compilation failed");
    const count = resp.manifests?.length ?? 0;
    if (resp.multiSite && Array.isArray(resp.sites)) {
      showFeedback(
        `Compiled ${count} draft manifest${count === 1 ? "" : "s"} across ${resp.sites.length} site${resp.sites.length === 1 ? "" : "s"} (${resp.sites.join(", ")})!`,
        "ok",
      );
    } else {
      const first = resp.manifests?.[0]?.action_name || "";
      showFeedback(
        `Compiled ${count} draft manifest${count === 1 ? "" : "s"} for ${resp.site}${first ? ` (${first})` : ""}!`,
        "ok",
      );
    }
  } catch (err) {
    showFeedback(`Compile error: ${err?.message || String(err)}`, "err");
  } finally {
    els.btnCompile.disabled = false;
  }
});

els.btnOpenReview.addEventListener("click", async () => {
  await sendRuntimeMessage({ type: "YAWEB_OPEN_REVIEW" });
  window.close();
});

els.btnClear.addEventListener("click", async () => {
  hideFeedback();
  const resp = await sendRuntimeMessage({ type: "YAWEB_CLEAR_SESSION" });
  els.siteInput.value = "";
  els.actionInput.value = "";
  if (resp?.ok) {
    const tab = await getActiveTab().catch(() => null);
    renderState(resp, tab);
  }
});

const syncMeta = () => {
  if (!currentState?.session) return;
  sendRuntimeMessage({
    type: "YAWEB_UPDATE_SESSION_META",
    site: els.siteInput.value.trim(),
    actionName: els.actionInput.value.trim(),
  }).catch(() => {});
};
els.siteInput.addEventListener("change", syncMeta);
els.actionInput.addEventListener("change", syncMeta);

[els.optRedact, els.optStatic, els.optCdp, els.optHud, els.optCompileAll].forEach((el) => {
  el.addEventListener("change", persistSettings);
});
els.serverUrlInput.addEventListener("change", persistSettings);

// Boot
refreshState().then(() => {
  refreshServerHealth(currentState?.settings?.serverUrl || "http://localhost:55915");
});
pollTimer = setInterval(() => {
  if (currentState?.session?.status === "recording") {
    refreshState().catch(() => {});
  }
}, 1200);
window.addEventListener("unload", () => {
  if (pollTimer) clearInterval(pollTimer);
});
