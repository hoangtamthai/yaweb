# yaweb Flow Recorder (Chrome & Firefox Extension)

A cross-browser **Manifest V3** extension for **Chrome** and **Firefox** that records real user interaction flows, full **HAR 1.2** network traffic, DOM accessibility/form snapshots, and verification hints so you can index any website into **yaweb (OpenAgentWeb)** in seconds.

## What It Captures

Every recording produces a complete `.trace.zip` archive (plus standalone `.har` and JSON downloads):

| Artifact | Purpose |
| :--- | :--- |
| **`recording.har`** | Standard **HAR 1.2** log capturing requests, headers, query params, JSON & form-urlencoded `postData`, response statuses, headers, and response bodies. |
| **`accessibility.json`** | Multi-page DOM snapshot of `<form>` fields, labels, selectors, `data-testid`s, and interactive elements (exact schema expected by `yaweb`'s compiler, prioritizing user-interacted forms first). |
| **`interactions.json`** | Coalesced user flow (`goto`, `fill`, `select`, `click`, `press`, `submit`) with `yaweb`-compatible semantic locators (`testid`, `label`, `placeholder`, `role`, `css`, `text`), pre-built Playwright fallback steps, and user-picked `verifyHints`. |
| **`metadata.json`** | Target `site`, optional `actionName`, `startUrl`, `endUrl`, duration, browser/capture mode, and summary stats. |

### Network Capture Architecture (Chrome & Firefox)

- **Single-Site vs. Multi-Site Toggle**: By default, recording locks onto the active tab. Flip **Across multiple sites & tabs** in the popup (before starting or live mid-recording) to capture user flows spanning multiple domains, OAuth/payment redirects, or multiple open browser tabs simultaneously.
  - Combined exports include top-level `recording.har`, `accessibility.json`, `interactions.json`, and `metadata.json` (`multiSite: true`, `sites: [...]`) **plus** per-site sub-bundles under `sites/<domain>/...` inside `.trace.zip`.
  - In **Flow Studio**, switch between **All Sites** (batch compile all captured sites to `yaweb` in one click) or any individual site chip to filter, export, or compile a single domain.
- **Chrome**: Uses `chrome.debugger` (CDP `Network` domain) when enabled for full DevTools-grade request/response bodies + headers across tracked tabs, combined with a `MAIN`-world `fetch`/`XHR`/`sendBeacon` hook and `webRequest` so recording continues seamlessly even if CDP is turned off.
- **Firefox**: Uses native `browser.webRequest.filterResponseData` to stream-capture full response bodies without any debugger infobar (requesting all-sites host permissions on toggle/start), combined with the `MAIN`-world `fetch`/`XHR` hook for step correlation.
- **Privacy-First Redaction (ON by default)**: Redacts `Authorization` tokens (preserving scheme e.g. `Bearer [REDACTED]`), `Cookie` / `Set-Cookie` values (preserving cookie names e.g. `sid=[REDACTED]` so `yaweb` detects `cookie_vault` requirements!), `X-API-Key`, password inputs, and sensitive JSON/query fields.

## Build

Zero npm dependencies required (uses Node.js >= 20 built-ins):

```bash
node extension/scripts/build.mjs
```

Outputs:
- `extension/dist/chrome/` — Unpacked Chrome MV3 extension
- `extension/dist/firefox/` — Unpacked Firefox MV3 extension
- `extension/dist/yaweb-recorder-chrome.zip` — Chrome archive
- `extension/dist/yaweb-recorder-firefox.xpi` — Firefox add-on package

## Install Locally

### Chrome / Chromium / Edge / Brave
1. Open `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** and select `extension/dist/chrome`

### Firefox
1. Open `about:debugging#/runtime/this-firefox`
2. Click **Load Temporary Add-on…**
3. Select `extension/dist/firefox/manifest.json` (or `extension/dist/yaweb-recorder-firefox.xpi`)

## Indexing Workflow

1. Navigate to the site you want to index, click the **yaweb** toolbar icon, and click **Start Recording**.
2. Perform the user action (fill forms, click buttons, navigate pages). Optionally click **Verify** on the floating bottom-right HUD pill and click a confirmation element on the page to record a `dom_selector_visible` rule.
3. Click **Stop & Review** to open the **yaweb Flow Studio**:
   - Filter and select/deselect captured HAR requests.
   - Review/prune user interaction steps and DOM forms.
   - Click **Save `.trace.zip`** or **Save `.har`** — then run:
     ```bash
     ./bin/yaweb-cli compile <recorded-file>.trace.zip
     ```
   - Or click **Compile to yaweb Server** (`POST http://localhost:55915/api/traces/compile`) to compile drafts straight into your local SQLite index and **Publish** with one click!

## Tests

```bash
node --test extension/test/extension.test.mjs
```
