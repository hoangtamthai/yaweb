const snippetEl = document.getElementById("endpointSnippet");
const copyBtn = document.getElementById("copyBtn");
const includeIdempotency = document.getElementById("includeIdempotency");
const includeApproval = document.getElementById("includeApproval");
const statusTextEl = document.getElementById("statusText");
const versionTag = document.getElementById("versionTag");
const modal = document.getElementById("changelogModal");
const closeModal = document.querySelector(".close-modal");

// Explorer elements
const tierGridEl = document.getElementById("tierGrid");
const globalDistBarEl = document.getElementById("globalDistBar");
const fastPathHeadlineEl = document.getElementById("fastPathHeadline");
const filterIndicatorEl = document.getElementById("filterIndicator");
const sitesStripEl = document.getElementById("sitesStrip");
const siteToolbarEl = document.getElementById("siteToolbar");
const selectedSiteTitleEl = document.getElementById("selectedSiteTitle");
const selectedSiteSubEl = document.getElementById("selectedSiteSub");
const routeSearchInputEl = document.getElementById("routeSearchInput");
const probeSiteBtn = document.getElementById("probeSiteBtn");
const toggleAuthDrawerBtn = document.getElementById("toggleAuthDrawerBtn");
const refreshExplorerBtn = document.getElementById("refreshExplorerBtn");
const explorerNoticeEl = document.getElementById("explorerNotice");
const siteAuthDrawerEl = document.getElementById("siteAuthDrawer");
const closeAuthDrawerBtn = document.getElementById("closeAuthDrawerBtn");
const authDrawerTitleEl = document.getElementById("authDrawerTitle");
const authDrawerStatusEl = document.getElementById("authDrawerStatus");
const authVaultFormEl = document.getElementById("authVaultForm");
const authCredTypeEl = document.getElementById("authCredType");
const authCredValueEl = document.getElementById("authCredValue");
const revokeCredBtn = document.getElementById("revokeCredBtn");
const authMcpExampleEl = document.getElementById("authMcpExample");
const routeMatrixEl = document.getElementById("routeMatrix");

const LEVELS = [
  { key: "http_public", rank: 1, short: "L1 · Direct HTTP", cls: "l1" },
  { key: "http_cookie", rank: 2, short: "L2 · HTTP + Cookie", cls: "l2" },
  { key: "http_auth", rank: 3, short: "L3 · HTTP + Auth", cls: "l3" },
  { key: "browser_public", rank: 4, short: "L4 · Blood Browser", cls: "l4" },
  { key: "browser_auth", rank: 5, short: "L5 · Browser + Auth", cls: "l5" },
];

const LEVEL_MAP = Object.fromEntries(LEVELS.map((l) => [l.key, l]));

let overviewData = null;
let selectedSiteId = "all";
let activeLevelFilter = "";
let searchQuery = "";
let expandedRouteIds = new Set();

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function showNotice(msg, kind = "ok") {
  explorerNoticeEl.textContent = msg;
  explorerNoticeEl.className = `explorer-notice${kind === "warn" ? " warn" : kind === "error" ? " error" : ""}`;
  explorerNoticeEl.style.display = "block";
}

function hideNotice() {
  explorerNoticeEl.style.display = "none";
}

// --- Connection Mode Snippet ---
function getSelectedTransport() {
  const checked = document.querySelector('input[name="transport"]:checked');
  return checked ? checked.value : "http";
}

function updateSnippet() {
  const origin = window.location.origin;
  const mode = getSelectedTransport();
  if (mode === "http") {
    snippetEl.textContent = `${origin}/mcp`;
  } else if (mode === "auth_mcp") {
    snippetEl.textContent = `curl -sS -X POST ${origin}/mcp/auth -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"check_site_auth","arguments":{"domain":"demo.yaweb.local"}}}'`;
  } else if (mode === "stdio") {
    snippetEl.textContent = JSON.stringify({
      mcpServers: {
        yaweb: { command: "./bin/yaweb-mcp", args: [] },
        "yaweb-auth": { command: "./bin/yaweb-auth-mcp", args: [] },
      },
    });
  } else {
    const headers = ['-H "Content-Type: application/json"'];
    if (includeIdempotency.checked) {
      headers.push('-H "Idempotency-Key: demo-booking-001"');
    }
    if (includeApproval.checked) {
      headers.push('-H "X-Approval-Token: change-me-local-dev-token"');
    }
    snippetEl.textContent = `curl -X POST ${origin}/api/actions/demo.yaweb.local/create_booking/execute ${headers.join(" ")} -d '{"guest_name":"Ada","date":"2026-12-25","guests":2}'`;
  }
}

document.querySelectorAll('input[name="transport"]').forEach((el) => {
  el.addEventListener("change", updateSnippet);
});
includeIdempotency.addEventListener("change", updateSnippet);
includeApproval.addEventListener("change", updateSnippet);

copyBtn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(snippetEl.textContent || "");
    copyBtn.textContent = "Copied!";
    setTimeout(() => {
      copyBtn.textContent = "Copy";
    }, 1500);
  } catch {
    copyBtn.textContent = "Select text";
  }
});

versionTag?.addEventListener("click", () => {
  modal.style.display = "block";
});
closeModal?.addEventListener("click", () => {
  modal.style.display = "none";
});
window.addEventListener("click", (e) => {
  if (e.target === modal) modal.style.display = "none";
});

// --- Explorer Rendering ---
function buildDistSegmentsHtml(levelCounts, total) {
  if (!total || total <= 0) return "";
  return LEVELS.map((lvl) => {
    const c = Number(levelCounts?.[lvl.key] || 0);
    if (c <= 0) return "";
    const pct = (c / total) * 100;
    return `<div class="dist-seg ${lvl.cls}" style="width: ${pct.toFixed(2)}%" title="${lvl.short}: ${c} route(s)"></div>`;
  }).join("");
}

function buildPipsHtml(fetchLevel) {
  const meta = LEVEL_MAP[fetchLevel] || LEVELS[0];
  let html = "";
  for (let i = 1; i <= 5; i++) {
    const active = i <= meta.rank ? `on-${meta.rank}` : "";
    html += `<span class="level-pip ${active}"></span>`;
  }
  return `
    <div class="level-pips" title="${escapeHtml(meta.short)}">${html}</div>
    <span class="level-label ${meta.cls}">${escapeHtml(meta.short)}</span>
  `;
}

function buildFastestCommand(siteDomain, route) {
  const origin = window.location.origin;
  const url = route.sampleUrl || `https://${siteDomain}${route.pattern}`;
  const method = route.httpMethod && route.httpMethod !== "BROWSER" ? route.httpMethod : "GET";

  if (route.fetchLevel === "http_public") {
    const methodFlag = method !== "GET" ? `-X ${method} ` : "";
    return {
      label: "Fastest direct cURL (L1 · no auth / no browser)",
      cmd: `curl -sS ${methodFlag}"${url}"`,
    };
  }
  if (route.fetchLevel === "http_cookie") {
    const cookies = (route.cookieNames || []).length > 0
      ? route.cookieNames.map((n) => `${n}=<value>`).join("; ")
      : "session=<value>";
    if (!route.authReady) {
      return {
        label: "Cookie missing — fetch via Auth MCP (/mcp/auth), then run fast HTTP",
        cmd: `curl -sS -X POST ${origin}/mcp/auth -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"capture_site_auth","arguments":{"domain":"${siteDomain}","url":"${url}"}}}'`,
      };
    }
    return {
      label: "Cookie cached in vault — ready for fast HTTP / cURL (L2)",
      cmd: `curl -sS -H "Cookie: ${cookies}" "${url}"`,
    };
  }
  if (route.fetchLevel === "http_auth") {
    const hdr = route.authHeaderName || "Authorization";
    const scheme = route.authScheme || "Bearer";
    if (!route.authReady) {
      return {
        label: "Authorization missing — store/fetch via Auth MCP (/mcp/auth), then run fast HTTP",
        cmd: `curl -sS -X POST ${origin}/mcp/auth -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"set_site_auth","arguments":{"domain":"${siteDomain}","credential_type":"authorization","value":"<token>","auth_scheme":"${scheme}"}}}'`,
      };
    }
    return {
      label: "Authorization cached in vault — ready for fast HTTP / cURL (L3)",
      cmd: `curl -sS -H "${hdr}: ${scheme} <token>" "${url}"`,
    };
  }
  const firstAction = route.actions?.[0];
  if (firstAction) {
    return {
      label: `${route.fetchLevel === "browser_auth" ? "L5 Browser + Auth" : "L4 Blood Browser"} required (${route.browserReason || "js_render"}) — execute via yaweb Action Runner`,
      cmd: `curl -sS -X POST ${origin}/api/actions/${siteDomain}/${firstAction.actionName}/execute -H "Content-Type: application/json" -d '{}'`,
    };
  }
  return {
    label: `Requires Blood Browser (${route.browserReason || "dom_render"})`,
    cmd: `./bin/yaweb-cli record "${url}" --site ${siteDomain}`,
  };
}

function getSelectedSite() {
  if (!overviewData || selectedSiteId === "all") return null;
  return (overviewData.sites || []).find((s) => s.id === selectedSiteId) || null;
}

function renderSummaryAndLegend() {
  const sum = overviewData?.summary;
  if (!sum) return;

  for (const lvl of LEVELS) {
    const el = document.getElementById(`count-${lvl.key}`);
    if (el) el.textContent = String(sum.levels?.[lvl.key] ?? 0);
  }

  tierGridEl.querySelectorAll(".tier-card").forEach((btn) => {
    const lvl = btn.getAttribute("data-level");
    btn.classList.toggle("active", lvl === activeLevelFilter);
  });

  const total = sum.totalRoutes || 0;
  const httpFast = (sum.levels?.http_public || 0) + (sum.levels?.http_cookie || 0) + (sum.levels?.http_auth || 0);
  const browserNeed = (sum.levels?.browser_public || 0) + (sum.levels?.browser_auth || 0);
  const fastPct = total > 0 ? Math.round((httpFast / total) * 100) : 0;

  fastPathHeadlineEl.innerHTML =
    `<b>${sum.totalSites}</b> site${sum.totalSites === 1 ? "" : "s"} · <b>${total}</b> route${total === 1 ? "" : "s"} · ` +
    `<span style="color:var(--lvl-1)">${fastPct}% direct HTTP/cURL (${httpFast})</span> · ` +
    `<span style="color:var(--lvl-4)">${browserNeed} browser</span> · ` +
    `<span style="color:var(--lvl-3)">${sum.authRequiredRoutes || 0} auth-gated</span>`;

  filterIndicatorEl.textContent = activeLevelFilter
    ? `Filtered: ${LEVEL_MAP[activeLevelFilter]?.short || activeLevelFilter} (click tier again to clear)`
    : "Click any level card above to filter routes";

  globalDistBarEl.innerHTML = buildDistSegmentsHtml(sum.levels, total);
}

function renderSitesStrip() {
  const sites = overviewData?.sites || [];
  const sum = overviewData?.summary || { totalRoutes: 0, totalActions: 0, levels: {} };

  if (sites.length === 0) {
    sitesStripEl.innerHTML =
      '<p class="muted-note">No sites indexed yet. Run <code>./bin/yaweb-cli seed</code> or <code>./bin/yaweb-cli record &lt;url&gt;</code>.</p>';
    siteToolbarEl.style.display = "none";
    return;
  }

  siteToolbarEl.style.display = "flex";

  const allCard = `
    <div class="site-card ${selectedSiteId === "all" ? "selected" : ""}" data-site-id="all">
      <div class="site-card-top">
        <span class="site-domain">All Indexed Sites</span>
        <span class="pill pill-muted">${sites.length} sites</span>
      </div>
      <div class="site-sub">${sum.totalRoutes} routes · ${sum.totalActions} actions</div>
      <div class="site-mini-bar">${buildDistSegmentsHtml(sum.levels, sum.totalRoutes)}</div>
      <div class="site-badges-row">
        <span class="pill pill-ok">⚡ ${sum.curlViableRoutes} HTTP/cURL</span>
        ${sum.browserRequiredRoutes > 0 ? `<span class="pill pill-browser">🌐 ${sum.browserRequiredRoutes} Browser</span>` : ""}
      </div>
    </div>
  `;

  const siteCards = sites
    .map((s) => {
      const dotCls = s.status === "degraded" ? "degraded" : s.status === "paused" ? "paused" : "";
      const vault = s.authVault || {};
      const missing = vault.missingCredentials || [];
      let authPill = '<span class="pill pill-ok">Public</span>';
      if (s.authRequiredCount > 0) {
        authPill = missing.length === 0
          ? '<span class="pill pill-ok">Auth Ready ✓</span>'
          : `<span class="pill pill-warn">Needs ${escapeHtml(missing.join(" + "))}</span>`;
      }
      return `
        <div class="site-card ${selectedSiteId === s.id ? "selected" : ""}" data-site-id="${escapeHtml(s.id)}">
          <div class="site-card-top">
            <span class="site-domain"><span class="online-dot ${dotCls}"></span>${escapeHtml(s.domain)}</span>
            ${authPill}
          </div>
          <div class="site-sub">${escapeHtml(s.displayName)} · ${s.totalRoutes} routes · ${s.totalActions} actions</div>
          <div class="site-mini-bar">${buildDistSegmentsHtml(s.levelCounts, s.totalRoutes)}</div>
          <div class="site-badges-row">
            <span class="pill pill-read">⚡ ${s.curlViableCount} HTTP</span>
            ${s.browserRequiredCount > 0 ? `<span class="pill pill-browser">🌐 ${s.browserRequiredCount} Browser</span>` : ""}
            ${s.authRequiredCount > 0 ? `<span class="pill pill-cookie">🔐 ${s.authRequiredCount} Auth</span>` : ""}
          </div>
        </div>
      `;
    })
    .join("");

  sitesStripEl.innerHTML = allCard + siteCards;
  sitesStripEl.querySelectorAll(".site-card").forEach((card) => {
    card.addEventListener("click", () => {
      selectedSiteId = card.getAttribute("data-site-id") || "all";
      if (selectedSiteId === "all") {
        siteAuthDrawerEl.style.display = "none";
      }
      renderExplorer();
    });
  });
}

function renderAuthDrawer(site) {
  if (!site) {
    siteAuthDrawerEl.style.display = "none";
    return;
  }
  const vault = site.authVault || {};
  authDrawerTitleEl.textContent = `Credential Vault & Auth MCP — ${site.domain}`;

  const chips = [
    `<span class="pill ${vault.hasActiveCookie ? "pill-ok" : "pill-muted"}">Cookie: ${vault.hasActiveCookie ? "Active ✓" : "Not stored"}</span>`,
    `<span class="pill ${vault.hasActiveAuthorization ? "pill-ok" : "pill-muted"}">Authorization: ${vault.hasActiveAuthorization ? "Active ✓" : "Not stored"}</span>`,
    `<span class="pill ${vault.hasActiveApiKey ? "pill-ok" : "pill-muted"}">API Key: ${vault.hasActiveApiKey ? "Active ✓" : "Not stored"}</span>`,
  ];
  for (const c of vault.credentials || []) {
    const names = (c.cookieNames || []).length ? ` (${c.cookieNames.join(", ")})` : "";
    chips.push(
      `<span class="pill ${c.status === "active" ? "pill-cookie" : "pill-danger"}">${escapeHtml(c.credentialType)} · ${escapeHtml(c.status)} · via ${escapeHtml(c.source)}${escapeHtml(names)}</span>`
    );
  }
  authDrawerStatusEl.innerHTML = chips.join("");

  const origin = window.location.origin;
  authMcpExampleEl.textContent = `curl -sS -X POST ${origin}/mcp/auth -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_site_auth","arguments":{"domain":"${site.domain}"}}}'`;
}

function renderRoutesMatrix() {
  const sites = overviewData?.sites || [];
  const selectedSite = getSelectedSite();

  if (selectedSite) {
    selectedSiteTitleEl.textContent = `${selectedSite.domain} (${selectedSite.displayName})`;
    const missing = selectedSite.authVault?.missingCredentials || [];
    selectedSiteSubEl.textContent =
      `${selectedSite.totalRoutes} routes · ${selectedSite.curlViableCount} direct HTTP/cURL · ${selectedSite.browserRequiredCount} browser` +
      (missing.length ? ` · Missing vault credentials: ${missing.join(", ")}` : " · Auth vault ready");
    probeSiteBtn.style.display = "inline-block";
    toggleAuthDrawerBtn.style.display = "inline-block";
    if (siteAuthDrawerEl.style.display !== "none") {
      renderAuthDrawer(selectedSite);
    }
  } else {
    selectedSiteTitleEl.textContent = "All Indexed Sites — Route Request Matrix";
    selectedSiteSubEl.textContent = "Select a specific site card above to probe fast-path HTTP or manage its encrypted Cookie/Auth vault.";
    probeSiteBtn.style.display = "none";
    toggleAuthDrawerBtn.style.display = "none";
    siteAuthDrawerEl.style.display = "none";
  }

  const targetSites = selectedSite ? [selectedSite] : sites;
  const rows = [];
  const q = searchQuery.trim().toLowerCase();

  for (const s of targetSites) {
    for (const r of s.routes || []) {
      if (activeLevelFilter && r.fetchLevel !== activeLevelFilter) continue;
      if (q) {
        const actionText = (r.actions || []).map((a) => `${a.tool} ${a.actionName}`).join(" ");
        const hay = `${s.domain} ${r.httpMethod} ${r.pattern} ${r.sampleUrl} ${r.fetchLevel} ${actionText}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      rows.push({ site: s, route: r });
    }
  }

  // Sort by fetchLevelRank ascending (fastest routes first) then domain & pattern
  rows.sort((a, b) => {
    const rDiff = (a.route.fetchLevelRank || 1) - (b.route.fetchLevelRank || 1);
    if (rDiff !== 0) return rDiff;
    if (a.site.domain !== b.site.domain) return a.site.domain.localeCompare(b.site.domain);
    return (a.route.pattern || "").localeCompare(b.route.pattern || "");
  });

  if (rows.length === 0) {
    routeMatrixEl.innerHTML =
      '<p class="muted-note">No routes match the current site / request-level filter.</p>';
    return;
  }

  routeMatrixEl.innerHTML = rows
    .map(({ site, route }) => {
      const uid = `${site.id}:${route.id}`;
      const isExpanded = expandedRouteIds.has(uid);
      const method = route.httpMethod || "GET";
      const flags = [];

      if (route.curlViable && !route.needsBrowser) {
        flags.push('<span class="pill pill-read">⚡ cURL / HTTP</span>');
      } else {
        const br = route.browserReason ? ` (${route.browserReason})` : "";
        flags.push(`<span class="pill pill-browser">🌐 Browser${escapeHtml(br)}</span>`);
      }

      if (route.needsCookie) {
        const names = (route.cookieNames || []).length ? `: ${route.cookieNames.join(", ")}` : "";
        const st = route.authReady ? "✓" : "needed";
        flags.push(
          `<span class="pill ${route.authReady ? "pill-ok" : "pill-cookie"}">🍪 Cookie${escapeHtml(names)} (${st})</span>`
        );
      }

      if (route.needsAuthorization) {
        const hdr = route.authHeaderName || "Authorization";
        const sch = route.authScheme ? ` ${route.authScheme}` : "";
        const st = route.authReady ? "✓" : "needed";
        flags.push(
          `<span class="pill ${route.authReady ? "pill-ok" : "pill-warn"}">🔑 ${escapeHtml(hdr)}${escapeHtml(sch)} (${st})</span>`
        );
      }

      if (route.httpProbeStatus !== null && route.httpProbeStatus !== undefined) {
        const ok = route.httpProbeStatus >= 200 && route.httpProbeStatus < 300;
        flags.push(
          `<span class="pill ${ok ? "pill-muted" : "pill-warn"}">HTTP ${escapeHtml(route.httpProbeStatus)}</span>`
        );
      }

      const actionsHtml = (route.actions || [])
        .map((a) => {
          const stCls = a.status === "published" ? "pill-ok" : "pill-muted";
          return `<span class="action-chip">${escapeHtml(a.tool)}</span><span class="pill ${stCls}">${escapeHtml(a.status)} · ${escapeHtml(a.sideEffect)}</span>`;
        })
        .join("");

      const snippet = buildFastestCommand(site.domain, route);

      return `
        <div class="route-card lvl-${escapeHtml(route.fetchLevel)} ${isExpanded ? "expanded" : ""}" data-uid="${escapeHtml(uid)}">
          <div class="route-main">
            <div class="route-path-col">
              <div class="route-title-line">
                <span class="method-tag method-${escapeHtml(method)}">${escapeHtml(method)}</span>
                <span class="route-pattern">${escapeHtml(route.pattern)}</span>
                ${selectedSiteId === "all" ? `<span class="route-site-tag">@ ${escapeHtml(site.domain)}</span>` : ""}
              </div>
              ${actionsHtml ? `<div class="route-actions-line">${actionsHtml}</div>` : ""}
            </div>
            <div class="level-meter-col">
              ${buildPipsHtml(route.fetchLevel)}
            </div>
            <div class="route-flags-col">
              ${flags.join("")}
            </div>
          </div>
          <div class="route-details">
            <div class="detail-grid">
              <div>
                <div class="detail-k">Sample URL</div>
                <div class="detail-v">${escapeHtml(route.sampleUrl)}</div>
              </div>
              <div>
                <div class="detail-k">Preferred Executor</div>
                <div class="detail-v">${escapeHtml(route.preferredExecutor)} (curlViable=${route.curlViable ? "true" : "false"})</div>
              </div>
              <div>
                <div class="detail-k">Auth Readiness</div>
                <div class="detail-v">${route.authReady ? "Ready" : "Missing credentials -> use Auth MCP (/mcp/auth)"}</div>
              </div>
              <div>
                <div class="detail-k">Last Probed</div>
                <div class="detail-v">${escapeHtml(route.lastProbedAt || "Not probed yet")}</div>
              </div>
            </div>
            <div class="auth-mcp-label">${escapeHtml(snippet.label)}</div>
            <div class="snippet-box">
              <code>${escapeHtml(snippet.cmd)}</code>
              <button type="button" class="mini-btn copy-route-cmd" data-cmd="${escapeHtml(snippet.cmd)}">Copy</button>
            </div>
          </div>
        </div>
      `;
    })
    .join("");

  routeMatrixEl.querySelectorAll(".route-main").forEach((rowEl) => {
    rowEl.addEventListener("click", () => {
      const card = rowEl.closest(".route-card");
      const uid = card.getAttribute("data-uid");
      if (expandedRouteIds.has(uid)) {
        expandedRouteIds.delete(uid);
        card.classList.remove("expanded");
      } else {
        expandedRouteIds.add(uid);
        card.classList.add("expanded");
      }
    });
  });

  routeMatrixEl.querySelectorAll(".copy-route-cmd").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const cmd = btn.getAttribute("data-cmd") || "";
      try {
        await navigator.clipboard.writeText(cmd);
        btn.textContent = "Copied!";
        setTimeout(() => {
          btn.textContent = "Copy";
        }, 1200);
      } catch {
        btn.textContent = "Error";
      }
    });
  });
}

function renderExplorer() {
  if (!overviewData) return;
  renderSummaryAndLegend();
  renderSitesStrip();
  renderRoutesMatrix();
}

// --- Event Listeners ---
tierGridEl.querySelectorAll(".tier-card").forEach((btn) => {
  btn.addEventListener("click", () => {
    const lvl = btn.getAttribute("data-level") || "";
    activeLevelFilter = activeLevelFilter === lvl ? "" : lvl;
    renderExplorer();
  });
});

routeSearchInputEl?.addEventListener("input", (e) => {
  searchQuery = e.target.value || "";
  renderRoutesMatrix();
});

refreshExplorerBtn?.addEventListener("click", () => {
  hideNotice();
  loadAllData();
});

toggleAuthDrawerBtn?.addEventListener("click", () => {
  const site = getSelectedSite();
  if (!site) return;
  const open = siteAuthDrawerEl.style.display !== "none";
  if (open) {
    siteAuthDrawerEl.style.display = "none";
  } else {
    renderAuthDrawer(site);
    siteAuthDrawerEl.style.display = "flex";
  }
});

closeAuthDrawerBtn?.addEventListener("click", () => {
  siteAuthDrawerEl.style.display = "none";
});

probeSiteBtn?.addEventListener("click", async () => {
  const site = getSelectedSite();
  if (!site) return;
  probeSiteBtn.disabled = true;
  probeSiteBtn.textContent = "Probing...";
  try {
    const res = await fetch(`/api/sites/${encodeURIComponent(site.id)}/probe`, { method: "POST" });
    const data = await res.json();
    if (!res.ok) {
      showNotice(data.message || "Probe failed", "error");
    } else {
      showNotice(
        `Probed ${data.domain}: ${data.totalRoutes} routes (${data.curlViableCount} cURL/HTTP fast-path, ${data.browserRequiredCount} browser, ${data.authRequiredCount} auth-gated).`,
        "ok"
      );
      await loadAllData();
    }
  } catch (err) {
    showNotice(`Probe request error: ${err}`, "error");
  } finally {
    probeSiteBtn.disabled = false;
    probeSiteBtn.textContent = "Probe Fast-Path";
  }
});

authVaultFormEl?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const site = getSelectedSite();
  if (!site) return;
  const credentialType = authCredTypeEl.value;
  const value = authCredValueEl.value.trim();
  if (!value) return;
  try {
    const res = await fetch(`/api/sites/${encodeURIComponent(site.id)}/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credentialType, value, source: "ui_vault" }),
    });
    const data = await res.json();
    if (!res.ok) {
      showNotice(data.message || "Failed to store credential", "error");
    } else {
      authCredValueEl.value = "";
      showNotice(`Encrypted & stored ${credentialType} credential for ${site.domain}.`, "ok");
      await loadAllData();
      const updated = getSelectedSite();
      if (updated) renderAuthDrawer(updated);
    }
  } catch (err) {
    showNotice(`Error storing credential: ${err}`, "error");
  }
});

revokeCredBtn?.addEventListener("click", async () => {
  const site = getSelectedSite();
  if (!site) return;
  try {
    const res = await fetch(`/api/sites/${encodeURIComponent(site.id)}/auth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credentialType: "all" }),
    });
    if (res.ok) {
      showNotice(`Revoked all stored credentials for ${site.domain}.`, "warn");
      await loadAllData();
      const updated = getSelectedSite();
      if (updated) renderAuthDrawer(updated);
    }
  } catch (err) {
    showNotice(`Error revoking credentials: ${err}`, "error");
  }
});

async function loadAllData() {
  try {
    const [healthRes, overviewRes] = await Promise.all([
      fetch("/health"),
      fetch("/api/sites/overview"),
    ]);
    if (healthRes.ok) {
      const health = await healthRes.json();
      statusTextEl.textContent = `SQLite ${String(health.sqlite?.mode || "wal").toUpperCase()} · ${health.sqlite?.sites ?? 0} sites · ${health.sqlite?.publishedManifests ?? 0} published`;
    }
    if (overviewRes.ok) {
      overviewData = await overviewRes.json();
      // Keep selection valid
      if (selectedSiteId !== "all" && !(overviewData.sites || []).some((s) => s.id === selectedSiteId)) {
        selectedSiteId = "all";
      }
      renderExplorer();
    } else {
      routeMatrixEl.innerHTML = '<p class="muted-note">Failed to load /api/sites/overview.</p>';
    }
  } catch {
    statusTextEl.textContent = "Offline";
    routeMatrixEl.innerHTML = '<p class="muted-note">Server unreachable.</p>';
  }
}

updateSnippet();
loadAllData();
