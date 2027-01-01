import { downloadFile, sendRuntimeMessage } from "./lib/browser_api.js";
import {
  hostMatchesSite,
  isLikelyApiEntry,
  isStaticAssetUrl,
  isStaticResourceType,
  mergeCapturedRequests,
} from "./lib/har_builder.js";
import {
  buildTraceBundle,
  buildTraceZip,
  extractCapturedSites,
  extractHostname,
  sanitizeActionName,
} from "./lib/flow_normalizer.js";

const els = {
  emptyState: document.getElementById("emptyState"),
  workspace: document.getElementById("workspace"),
  siteScopeBar: document.getElementById("siteScopeBar"),
  siteScopeChips: document.getElementById("siteScopeChips"),
  siteInput: document.getElementById("siteInput"),
  actionInput: document.getElementById("actionInput"),
  serverUrlInput: document.getElementById("serverUrlInput"),
  serverBadge: document.getElementById("serverBadge"),
  dashboardLink: document.getElementById("dashboardLink"),
  optRedact: document.getElementById("optRedact"),
  optStatic: document.getElementById("optStatic"),
  optCompileAll: document.getElementById("optCompileAll"),
  btnDownloadZip: document.getElementById("btnDownloadZip"),
  btnDownloadHar: document.getElementById("btnDownloadHar"),
  btnDownloadAcc: document.getElementById("btnDownloadAcc"),
  btnDownloadFlow: document.getElementById("btnDownloadFlow"),
  btnCompile: document.getElementById("btnCompile"),
  cliSnippet: document.getElementById("cliSnippet"),
  btnCopyCli: document.getElementById("btnCopyCli"),
  statusBanner: document.getElementById("statusBanner"),
  sHar: document.getElementById("sHar"),
  sApi: document.getElementById("sApi"),
  sSteps: document.getElementById("sSteps"),
  sForms: document.getElementById("sForms"),
  sPages: document.getElementById("sPages"),
  sSites: document.getElementById("sSites"),
  netFilterInput: document.getElementById("netFilterInput"),
  netApiOnly: document.getElementById("netApiOnly"),
  netSameSite: document.getElementById("netSameSite"),
  btnSelAll: document.getElementById("btnSelAll"),
  btnSelApi: document.getElementById("btnSelApi"),
  btnSelNone: document.getElementById("btnSelNone"),
  networkTbody: document.getElementById("networkTbody"),
  reqDetail: document.getElementById("reqDetail"),
  detailTitle: document.getElementById("detailTitle"),
  detailReq: document.getElementById("detailReq"),
  detailResp: document.getElementById("detailResp"),
  btnCloseDetail: document.getElementById("btnCloseDetail"),
  stepsList: document.getElementById("stepsList"),
  browserPlanPreview: document.getElementById("browserPlanPreview"),
  pagesList: document.getElementById("pagesList"),
  formsList: document.getElementById("formsList"),
  verifyKind: document.getElementById("verifyKind"),
  verifyValue: document.getElementById("verifyValue"),
  btnAddVerify: document.getElementById("btnAddVerify"),
  verifyList: document.getElementById("verifyList"),
  compiledCount: document.getElementById("compiledCount"),
  compiledEmpty: document.getElementById("compiledEmpty"),
  compiledResults: document.getElementById("compiledResults"),
};

let fullSession = null;
let capturedSites = [];
let activeSiteFilter = ""; // "" = All Sites
let mergedRequests = [];
let selectedRequestIds = new Set();
let excludedInteractionIds = new Set();
let activeDetailReqId = null;

function showBanner(text, kind = "ok") {
  els.statusBanner.textContent = text;
  els.statusBanner.className = `banner ${kind}`;
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isMultiSiteAllMode() {
  return !activeSiteFilter && capturedSites.length > 1;
}

function getBuildOptions() {
  return {
    filterSite: activeSiteFilter,
    site: activeSiteFilter || els.siteInput.value.trim() || fullSession?.site || "",
    actionName: sanitizeActionName(els.actionInput.value.trim()),
    redactSecrets: els.optRedact.checked,
    excludeStaticAssets: els.optStatic.checked,
    selectedRequestIds,
    excludedInteractionIds,
    compileAll: els.optCompileAll.checked,
    prettyJson: true,
  };
}

function getCurrentBundle() {
  if (!fullSession) return null;
  return buildTraceBundle(fullSession, getBuildOptions());
}

function getFilteredRequests() {
  const q = els.netFilterInput.value.trim().toLowerCase();
  const apiOnly = els.netApiOnly.checked;
  const sameSite = els.netSameSite.checked;
  const excludeStatic = els.optStatic.checked;
  const site = (activeSiteFilter || els.siteInput.value.trim()).toLowerCase();

  return mergedRequests.filter((r) => {
    if (excludeStatic && (isStaticAssetUrl(r.url) || isStaticResourceType(r.resourceType))) {
      return false;
    }
    const reqSite = String(r.site || extractHostname(r.pageUrl || r.url)).toLowerCase();
    const reqHost = extractHostname(r.url);
    if (activeSiteFilter && !hostMatchesSite(reqSite, activeSiteFilter) && !hostMatchesSite(reqHost, activeSiteFilter)) {
      return false;
    }
    if (apiOnly && !isLikelyApiEntry(r)) return false;
    if (sameSite && site && !hostMatchesSite(reqHost, site)) return false;
    if (q) {
      const hay = `${r.method} ${r.status} ${reqSite} ${r.url} ${r.responseMimeType || ""} ${r.source || ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderSiteScopeBar() {
  capturedSites = extractCapturedSites(fullSession);
  const showBar = capturedSites.length > 1 || Boolean(fullSession?.multiSite);
  els.siteScopeBar.classList.toggle("hidden", !showBar);
  if (!showBar) return;

  const totalReqs = mergedRequests.length;
  const allBtn = `<button type="button" class="scope-chip ${activeSiteFilter === "" ? "active" : ""}" data-site="">All Sites (${capturedSites.length}) · ${totalReqs} req</button>`;
  const siteBtns = capturedSites
    .map(
      (s) =>
        `<button type="button" class="scope-chip ${activeSiteFilter === s.site ? "active" : ""}" data-site="${escapeHtml(s.site)}">${escapeHtml(s.site)} · ${s.requests}r / ${s.interactions}s</button>`,
    )
    .join("");
  els.siteScopeChips.innerHTML = allBtn + siteBtns;
}

function formatLocator(loc) {
  if (!loc) return "—";
  if (loc.strategy === "testid") return `testid="${loc.testId}"`;
  if (loc.strategy === "label") return `label="${loc.text}"`;
  if (loc.strategy === "placeholder") return `placeholder="${loc.text}"`;
  if (loc.strategy === "role") return `role=${loc.role}("${loc.name || ""}")`;
  if (loc.strategy === "text") return `text="${loc.text}"`;
  return `css="${loc.selector || ""}"`;
}

function renderStatsAndCli() {
  const bundle = getCurrentBundle();
  if (!bundle) return;

  els.sHar.textContent = String(bundle.stats.harEntries);
  els.sApi.textContent = String(bundle.stats.apiEntries);
  els.sSteps.textContent = String(bundle.stats.interactions);
  els.sForms.textContent = String(bundle.stats.forms);
  els.sPages.textContent = String(bundle.stats.pages);
  els.sSites.textContent = String(bundle.stats.sites || 1);

  const multiAll = isMultiSiteAllMode();
  els.btnDownloadZip.textContent = multiAll
    ? `⬇ Save Multi-Site .trace.zip (${capturedSites.length})`
    : activeSiteFilter
      ? `⬇ Save ${activeSiteFilter} .trace.zip`
      : "⬇ Save .trace.zip";
  els.btnCompile.textContent = multiAll
    ? `⚡ Compile All ${capturedSites.length} Sites`
    : activeSiteFilter
      ? `⚡ Compile ${activeSiteFilter}`
      : "⚡ Compile to yaweb Server";

  const siteArg = bundle.metadata.site ? ` --site ${bundle.metadata.site}` : "";
  const actArg = bundle.metadata.actionName ? ` --action ${bundle.metadata.actionName}` : "";
  const allArg = els.optCompileAll.checked ? " --all" : "";
  els.cliSnippet.textContent = multiAll
    ? `./bin/yaweb-cli compile ${bundle.filenames.traceZip} --all   # contains combined HAR + sites/<domain>/ sub-bundles`
    : `./bin/yaweb-cli compile ${bundle.filenames.traceZip}${siteArg}${actArg}${allArg}`;

  els.browserPlanPreview.textContent = JSON.stringify(bundle.interactions.browserPlan, null, 2);
}

function renderNetworkTable() {
  const visible = getFilteredRequests();
  if (visible.length === 0) {
    els.networkTbody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:var(--fg2);padding:20px;">No captured requests match the current filter.</td></tr>`;
    return;
  }

  els.networkTbody.innerHTML = visible
    .map((r) => {
      const checked = selectedRequestIds.has(r.id) ? "checked" : "";
      const methodCls = ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(r.method)
        ? `m-${r.method}`
        : "m-OTHER";
      const status = Number(r.status || 0);
      const statusCls = status >= 400 ? "status-err" : status >= 300 ? "status-warn" : "status-ok";
      const rowCls = r.id === activeDetailReqId ? "selected-row" : "";
      const reqSite = r.site || extractHostname(r.pageUrl || r.url);
      return `<tr data-id="${escapeHtml(r.id)}" class="${rowCls}">
        <td><input type="checkbox" class="req-check" data-id="${escapeHtml(r.id)}" ${checked} /></td>
        <td><span class="method-pill ${methodCls}">${escapeHtml(r.method)}</span></td>
        <td class="mono ${statusCls}">${status || "—"}</td>
        <td class="mono" style="color:#7dd3fc;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(reqSite)}">${escapeHtml(reqSite)}</td>
        <td class="mono url-cell" title="${escapeHtml(r.url)}">${escapeHtml(r.url)}</td>
        <td class="mono" style="color:var(--fg2);">${escapeHtml(r.responseMimeType || r.resourceType || "—")}</td>
        <td class="mono">${Math.round(Number(r.durationMs || 0))}ms</td>
        <td class="mono" style="color:var(--fg2);">${escapeHtml((r.sources || [r.source]).join("+"))}</td>
      </tr>`;
    })
    .join("");
}

function openRequestDetail(reqId) {
  const req = mergedRequests.find((r) => r.id === reqId);
  if (!req) return;
  activeDetailReqId = reqId;
  renderNetworkTable();

  // Build single-entry HAR preview so user sees exact redacted output
  const singleBundle = buildTraceBundle(
    { ...fullSession, requests: [req] },
    { ...getBuildOptions(), selectedRequestIds: null, excludeStaticAssets: false },
  );
  const harEntry = singleBundle.har.log.entries[0];

  els.detailTitle.textContent = `${req.method} ${req.url}`;
  els.detailReq.textContent = JSON.stringify(harEntry?.request || req, null, 2);
  els.detailResp.textContent = JSON.stringify(harEntry?.response || {}, null, 2);
  els.reqDetail.classList.remove("hidden");
}

function renderSteps() {
  const fullBundle = buildTraceBundle(fullSession, {
    ...getBuildOptions(),
    excludedInteractionIds: null,
  });
  const steps = fullBundle.interactions.steps || [];
  if (steps.length === 0) {
    els.stepsList.innerHTML = `<p class="sub">No DOM interaction steps captured yet.</p>`;
    return;
  }

  els.stepsList.innerHTML = steps
    .map((st, idx) => {
      const checked = !excludedInteractionIds.has(st.id) ? "checked" : "";
      const summary =
        st.action === "goto"
          ? st.url
          : st.action === "fill" || st.action === "select"
            ? `${st.fieldName || st.label || "field"} = ${JSON.stringify(st.value ?? "")}`
            : st.action === "press"
              ? `Key: ${st.key}`
              : st.text || st.href || st.formAction || st.tag || "";
      return `<div class="step-item">
        <input type="checkbox" class="step-check" data-id="${escapeHtml(st.id)}" ${checked} />
        <div class="step-body">
          <div class="step-head">
            <span class="mono" style="color:var(--fg2);font-size:11px;">#${idx + 1}</span>
            <span class="step-tag">${escapeHtml(st.action)}</span>
            ${st.site && (capturedSites.length > 1 || fullSession?.multiSite) ? `<span class="site-tag">${escapeHtml(st.site)}</span>` : ""}
            <span class="loc-pill">${escapeHtml(formatLocator(st.locator))}</span>
          </div>
          <div class="step-val">${escapeHtml(summary)}</div>
        </div>
      </div>`;
    })
    .join("");
}

function renderDom() {
  const bundle = getCurrentBundle();
  if (!bundle) return;

  const pages = bundle.accessibility.pages || [];
  els.pagesList.innerHTML =
    pages.length === 0
      ? `<p class="sub">No pages captured.</p>`
      : pages
          .map(
            (p) => `<div class="form-card">
              <div class="mono accent">${escapeHtml(p.url)}</div>
              <div class="sub" style="margin:2px 0 0;">${escapeHtml(p.title || "(untitled)")} · ${p.formsCount} form(s) · ${p.interactiveCount} interactive elements</div>
            </div>`,
          )
          .join("");

  const forms = bundle.accessibility.forms || [];
  els.formsList.innerHTML =
    forms.length === 0
      ? `<p class="sub">No HTML forms detected on visited pages.</p>`
      : forms
          .map((f, idx) => {
            const fieldsHtml = (f.fields || [])
              .map(
                (fld) =>
                  `<div class="mono" style="font-size:11.5px;margin-top:4px;">• <b>${escapeHtml(fld.name)}</b> (${escapeHtml(fld.type)}${fld.required ? ", required" : ""}) — <code>${escapeHtml(fld.selector || "")}</code>${fld.value ? ` = ${escapeHtml(JSON.stringify(fld.value))}` : ""}</div>`,
              )
              .join("");
            return `<div class="form-card">
              <div class="step-head">
                <span class="step-tag">${escapeHtml(f.method || "GET")}</span>
                <span class="mono">${escapeHtml(f.action || "/")}</span>
                ${idx === 0 ? `<span class="pill-count" style="color:#86efac;">primary fallback</span>` : ""}
              </div>
              <div class="sub" style="margin:4px 0;">Submit: ${escapeHtml(f.submitText || f.submitSelector || "none")} · Page: ${escapeHtml(f.pageUrl || "")}</div>
              ${fieldsHtml || `<div class="sub">No named fields</div>`}
            </div>`;
          })
          .join("");
}

function renderVerifyHints() {
  const rawHints = Array.isArray(fullSession?.verifyHints) ? fullSession.verifyHints : [];
  const visible = rawHints
    .map((h, idx) => ({ h, idx }))
    .filter(({ h }) => {
      if (!activeSiteFilter) return true;
      const hintSite = String(h.site || extractHostname(h.pageUrl || "")).toLowerCase();
      return !hintSite || hostMatchesSite(hintSite, activeSiteFilter);
    });

  if (visible.length === 0) {
    els.verifyList.innerHTML = `<p class="sub">No custom DOM/URL verify hints for this scope yet. Add one above or use the <b>Verify</b> picker on the recording HUD.</p>`;
    return;
  }

  els.verifyList.innerHTML = visible
    .map(
      ({ h, idx }) => `<div class="verify-item">
        <div>
          <span class="step-tag">${escapeHtml(h.kind)}</span>
          ${h.site && (capturedSites.length > 1 || fullSession?.multiSite) ? `<span class="site-tag" style="margin-left:6px;">${escapeHtml(h.site)}</span>` : ""}
          <span class="mono" style="margin-left:8px;">${escapeHtml(h.selector || h.pattern || "")}</span>
          ${h.sampleText ? `<div class="sub" style="margin:4px 0 0;">Sample text: ${escapeHtml(h.sampleText)}</div>` : ""}
        </div>
        <button class="btn-mini btn-rm-verify" data-idx="${idx}" type="button">Remove</button>
      </div>`,
    )
    .join("");
}

function renderAll() {
  renderSiteScopeBar();
  renderStatsAndCli();
  renderNetworkTable();
  renderSteps();
  renderDom();
  renderVerifyHints();
}

async function checkServer() {
  const base = els.serverUrlInput.value.trim().replace(/\/+$/, "") || "http://localhost:55915";
  els.dashboardLink.href = `${base}/dashboard?key=debug-key`;
  els.serverBadge.textContent = "Checking…";
  els.serverBadge.className = "server-badge";
  try {
    const resp = await sendRuntimeMessage({ type: "YAWEB_CHECK_SERVER", serverUrl: base });
    if (resp?.ok && resp.status === "ok") {
      els.serverBadge.textContent = `Online · ${resp.sqlite?.publishedManifests ?? 0} published`;
      els.serverBadge.className = "server-badge online";
    } else {
      throw new Error(resp?.error || "Offline");
    }
  } catch {
    els.serverBadge.textContent = "Offline";
    els.serverBadge.className = "server-badge offline";
  }
}

function switchTab(tabName) {
  document.querySelectorAll(".tab").forEach((t) => {
    t.classList.toggle("active", t.dataset.tab === tabName);
  });
  document.querySelectorAll(".tab-panel").forEach((p) => {
    p.classList.toggle("hidden", p.id !== `tab-${tabName}`);
  });
}

document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

// Site scope chip selection (multi-site mode)
els.siteScopeChips.addEventListener("click", (e) => {
  const btn = e.target.closest(".scope-chip");
  if (!btn) return;
  activeSiteFilter = btn.dataset.site || "";
  els.siteInput.value = activeSiteFilter || fullSession?.site || "";
  renderAll();
});

// Network selection & detail events
els.networkTbody.addEventListener("click", (e) => {
  const check = e.target.closest(".req-check");
  if (check) {
    const id = check.dataset.id;
    if (check.checked) selectedRequestIds.add(id);
    else selectedRequestIds.delete(id);
    renderStatsAndCli();
    return;
  }
  const row = e.target.closest("tr[data-id]");
  if (row) {
    openRequestDetail(row.dataset.id);
  }
});

els.btnCloseDetail.addEventListener("click", () => {
  activeDetailReqId = null;
  els.reqDetail.classList.add("hidden");
  renderNetworkTable();
});

[els.netFilterInput, els.netApiOnly, els.netSameSite].forEach((el) => {
  el.addEventListener("input", renderNetworkTable);
  el.addEventListener("change", renderNetworkTable);
});

els.btnSelAll.addEventListener("click", () => {
  for (const r of getFilteredRequests()) selectedRequestIds.add(r.id);
  renderAll();
});
els.btnSelApi.addEventListener("click", () => {
  selectedRequestIds.clear();
  for (const r of getFilteredRequests()) {
    if (isLikelyApiEntry(r)) selectedRequestIds.add(r.id);
  }
  renderAll();
});
els.btnSelNone.addEventListener("click", () => {
  selectedRequestIds.clear();
  renderAll();
});

// Step inclusion toggles
els.stepsList.addEventListener("change", (e) => {
  const check = e.target.closest(".step-check");
  if (!check) return;
  const id = check.dataset.id;
  if (check.checked) excludedInteractionIds.delete(id);
  else excludedInteractionIds.add(id);
  renderStatsAndCli();
});

// Verify rules add/remove
els.btnAddVerify.addEventListener("click", async () => {
  const kind = els.verifyKind.value;
  const val = els.verifyValue.value.trim();
  if (!val) return;
  if (!Array.isArray(fullSession.verifyHints)) fullSession.verifyHints = [];
  const targetSite = activeSiteFilter || els.siteInput.value.trim().toLowerCase() || fullSession.site || "";
  fullSession.verifyHints.push(
    kind === "dom_selector_visible"
      ? { kind, selector: val, site: targetSite, pageUrl: fullSession.endUrl || fullSession.startUrl }
      : { kind, pattern: val, site: targetSite },
  );
  els.verifyValue.value = "";
  await sendRuntimeMessage({ type: "YAWEB_UPDATE_SESSION_META", verifyHints: fullSession.verifyHints });
  renderAll();
});

els.verifyList.addEventListener("click", async (e) => {
  const btn = e.target.closest(".btn-rm-verify");
  if (!btn) return;
  const idx = Number(btn.dataset.idx);
  if (Number.isInteger(idx) && Array.isArray(fullSession.verifyHints)) {
    fullSession.verifyHints.splice(idx, 1);
    await sendRuntimeMessage({ type: "YAWEB_UPDATE_SESSION_META", verifyHints: fullSession.verifyHints });
    renderAll();
  }
});

// Inputs & settings changes
[els.siteInput, els.actionInput, els.optRedact, els.optStatic, els.optCompileAll].forEach((el) => {
  el.addEventListener("change", () => {
    renderAll();
    sendRuntimeMessage({
      type: "YAWEB_UPDATE_SESSION_META",
      site: els.siteInput.value.trim(),
      actionName: els.actionInput.value.trim(),
    }).catch(() => {});
  });
});

els.serverUrlInput.addEventListener("change", () => {
  sendRuntimeMessage({
    type: "YAWEB_UPDATE_SETTINGS",
    settings: { serverUrl: els.serverUrlInput.value.trim() || "http://localhost:55915" },
  }).catch(() => {});
  checkServer();
});

// Exports
els.btnDownloadZip.addEventListener("click", async () => {
  try {
    const { zipBytes, filename } = await buildTraceZip(fullSession, getBuildOptions());
    await downloadFile(zipBytes, filename, "application/zip", false);
    showBanner(`Saved ${filename} (contains recording.har, accessibility.json, interactions.json, metadata.json)`, "ok");
  } catch (err) {
    showBanner(`ZIP export failed: ${err?.message || String(err)}`, "err");
  }
});

els.btnDownloadHar.addEventListener("click", async () => {
  try {
    const bundle = getCurrentBundle();
    await downloadFile(JSON.stringify(bundle.har, null, 2), bundle.filenames.har, "application/json", false);
    showBanner(`Saved standard HAR 1.2 file: ${bundle.filenames.har}`, "ok");
  } catch (err) {
    showBanner(`HAR export failed: ${err?.message || String(err)}`, "err");
  }
});

els.btnDownloadAcc.addEventListener("click", async () => {
  const bundle = getCurrentBundle();
  await downloadFile(
    JSON.stringify(bundle.accessibility, null, 2),
    bundle.filenames.accessibility,
    "application/json",
    false,
  );
  showBanner(`Saved ${bundle.filenames.accessibility}`, "ok");
});

els.btnDownloadFlow.addEventListener("click", async () => {
  const bundle = getCurrentBundle();
  await downloadFile(
    JSON.stringify(bundle.interactions, null, 2),
    bundle.filenames.interactions,
    "application/json",
    false,
  );
  showBanner(`Saved ${bundle.filenames.interactions}`, "ok");
});

els.btnCopyCli.addEventListener("click", async () => {
  await navigator.clipboard.writeText(els.cliSnippet.textContent || "");
  els.btnCopyCli.textContent = "Copied!";
  setTimeout(() => {
    els.btnCopyCli.textContent = "Copy CLI";
  }, 1500);
});

// Compile directly to yaweb server
els.btnCompile.addEventListener("click", async () => {
  els.btnCompile.disabled = true;
  try {
    const opts = getBuildOptions();
    const serverUrl = els.serverUrlInput.value.trim().replace(/\/+$/, "") || "http://localhost:55915";
    const resp = await sendRuntimeMessage({
      type: "YAWEB_COMPILE_TO_SERVER",
      options: {
        filterSite: opts.filterSite,
        site: opts.site,
        actionName: opts.actionName,
        redactSecrets: opts.redactSecrets,
        excludeStaticAssets: opts.excludeStaticAssets,
        compileAll: opts.compileAll,
        compileAllSites: isMultiSiteAllMode(),
        selectedRequestIds: Array.from(selectedRequestIds),
        excludedInteractionIds: Array.from(excludedInteractionIds),
        serverUrl,
      },
    });
    if (!resp?.ok) throw new Error(resp?.error || "Server compilation failed");

    const manifests = resp.manifests || [];
    els.compiledCount.textContent = String(manifests.length);
    els.compiledEmpty.classList.add("hidden");
    els.compiledResults.innerHTML = manifests
      .map(
        (m) => `<div class="manifest-card" data-mid="${escapeHtml(m.id)}">
          <div>
            <div class="mono accent">${escapeHtml(m.site || resp.site)}.${escapeHtml(m.action_name)} <span class="pill-count">v${m.version}</span></div>
            <div class="sub" style="margin:3px 0 0;">Kind: <code>${escapeHtml(m.kind)}</code> · Side-effect: <code>${escapeHtml(m.side_effect)}</code> · Status: <b class="m-status">${escapeHtml(m.status)}</b></div>
          </div>
          <div style="display:flex;gap:8px;align-items:center;">
            <a class="btn-mini" href="${escapeHtml(serverUrl)}/api/manifests/${escapeHtml(m.id)}" target="_blank" rel="noreferrer">JSON ↗</a>
            <button class="btn btn-green btn-publish-manifest" data-id="${escapeHtml(m.id)}" style="padding:6px 12px;font-size:12px;" type="button">Publish</button>
          </div>
        </div>`,
      )
      .join("");

    const siteSummary =
      resp.multiSite && Array.isArray(resp.sites)
        ? `${resp.sites.length} site(s) (${resp.sites.join(", ")})`
        : resp.site;
    showBanner(
      `Compiled ${manifests.length} draft manifest(s) and ${resp.routeTemplates?.length || 0} route template(s) for ${siteSummary}!`,
      "ok",
    );
    switchTab("compiled");
  } catch (err) {
    showBanner(`Compile failed: ${err?.message || String(err)}`, "err");
  } finally {
    els.btnCompile.disabled = false;
  }
});

// Publish compiled manifest directly from Review Studio
els.compiledResults.addEventListener("click", async (e) => {
  const btn = e.target.closest(".btn-publish-manifest");
  if (!btn) return;
  const id = btn.dataset.id;
  const serverUrl = els.serverUrlInput.value.trim().replace(/\/+$/, "") || "http://localhost:55915";
  btn.disabled = true;
  try {
    const res = await fetch(`${serverUrl}/api/manifests/${encodeURIComponent(id)}/publish`, { method: "POST" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    btn.textContent = "Published ✓";
    const card = btn.closest(".manifest-card");
    const stEl = card?.querySelector(".m-status");
    if (stEl) stEl.textContent = "published";
    showBanner(`Published manifest ${id} — now live over MCP and REST!`, "ok");
    checkServer();
  } catch (err) {
    btn.disabled = false;
    showBanner(`Publish failed: ${err?.message || String(err)}`, "err");
  }
});

// Boot
async function init() {
  const resp = await sendRuntimeMessage({ type: "YAWEB_GET_FULL_SESSION" });
  if (!resp?.ok || !resp.fullSession) {
    els.emptyState.classList.remove("hidden");
    return;
  }

  fullSession = resp.fullSession;
  const s = resp.settings || {};

  els.workspace.classList.remove("hidden");
  els.siteInput.value = fullSession.site || extractHostname(fullSession.startUrl || "");
  els.actionInput.value = fullSession.actionName || "";
  els.serverUrlInput.value = s.serverUrl || "http://localhost:55915";
  els.optRedact.checked = s.redactSecrets !== false;
  els.optStatic.checked = s.excludeStaticAssets !== false;
  els.optCompileAll.checked = Boolean(s.compileAll);

  mergedRequests = mergeCapturedRequests(fullSession.requests || []);
  selectedRequestIds = new Set(mergedRequests.map((r) => r.id));

  renderAll();
  checkServer();
}

init();
