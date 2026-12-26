const snippetEl = document.getElementById("endpointSnippet");
const copyBtn = document.getElementById("copyBtn");
const includeIdempotency = document.getElementById("includeIdempotency");
const includeApproval = document.getElementById("includeApproval");
const actionListEl = document.getElementById("actionList");
const statusTextEl = document.getElementById("statusText");
const versionTag = document.getElementById("versionTag");
const modal = document.getElementById("changelogModal");
const closeModal = document.querySelector(".close-modal");

function getSelectedTransport() {
  const checked = document.querySelector('input[name="transport"]:checked');
  return checked ? checked.value : "http";
}

function updateSnippet() {
  const origin = window.location.origin;
  const mode = getSelectedTransport();
  if (mode === "http") {
    snippetEl.textContent = `${origin}/mcp`;
  } else if (mode === "stdio") {
    snippetEl.textContent = JSON.stringify({
      mcpServers: {
        yaweb: {
          command: "npx",
          args: ["tsx", "src/mcp.ts"],
        },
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

async function loadStatusAndActions() {
  try {
    const [healthRes, manifestsRes] = await Promise.all([
      fetch("/health"),
      fetch("/api/manifests?status=published"),
    ]);
    if (healthRes.ok) {
      const health = await healthRes.json();
      statusTextEl.textContent = `SQLite ${String(health.sqlite?.mode || "wal").toUpperCase()} · ${health.sqlite?.publishedManifests ?? 0} actions`;
    }
    if (manifestsRes.ok) {
      const data = await manifestsRes.json();
      const items = data.manifests || [];
      if (items.length === 0) {
        actionListEl.innerHTML =
          '<p style="color: var(--secondary-foreground);">No published actions yet. Run <code>npm run seed</code>.</p>';
      } else {
        actionListEl.innerHTML = items
          .map((item) => {
            const se = item.manifest.side_effect;
            const pillClass =
              se === "read"
                ? "pill pill-read"
                : se === "write_irreversible"
                  ? "pill pill-danger"
                  : "pill pill-write";
            return `<div class="action-row">
              <div>
                <div class="action-name">${item.tool}</div>
                <div style="font-size:0.78rem;color:var(--secondary-foreground);">v${item.manifest.version} · ${item.manifest.execution_plan.kind} · drift ${item.manifest.drift_score}%</div>
              </div>
              <span class="${pillClass}">${se}</span>
            </div>`;
          })
          .join("");
      }
    }
  } catch {
    statusTextEl.textContent = "Offline";
  }
}

updateSnippet();
loadStatusAndActions();
