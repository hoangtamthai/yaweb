import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  buildHarDocument,
  mergeCapturedRequests,
  redactHeaderValue,
  REDACTED_VALUE,
} from "../src/lib/har_builder.js";
import {
  buildBrowserSteps,
  buildTraceBundle,
  buildTraceZip,
  coalesceInteractions,
  extractCapturedSites,
  filterSessionBySite,
} from "../src/lib/flow_normalizer.js";
import { createZipBytes } from "../src/lib/zip_writer.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EXT_ROOT = path.resolve(__dirname, "..");

test("redacts auth headers while preserving scheme and cookie names for yaweb", () => {
  assert.equal(redactHeaderValue("Authorization", "Bearer eyJhbGciOiJIUzI1NiJ9.secret"), "Bearer [REDACTED]");
  assert.equal(redactHeaderValue("Authorization", "Basic dXNlcjpwYXNz"), "Basic [REDACTED]");
  assert.equal(
    redactHeaderValue("Cookie", "session_id=abc123; csrf_token=xyz789"),
    "session_id=[REDACTED]; csrf_token=[REDACTED]",
  );
  assert.equal(
    redactHeaderValue("Set-Cookie", "sid=supersecret; Path=/; HttpOnly; Secure"),
    "sid=[REDACTED]; Path=/; HttpOnly; Secure",
  );
  assert.equal(redactHeaderValue("X-API-Key", "sk_live_123456"), REDACTED_VALUE);
  assert.equal(redactHeaderValue("Content-Type", "application/json"), "application/json");
});

test("builds standard HAR 1.2, merges multi-source duplicates, filters static assets, and redacts secrets", () => {
  const session = {
    site: "shop.example.com",
    startUrl: "https://shop.example.com/items/42",
    startedAt: "2026-12-28T00:00:00.000Z",
    endedAt: "2026-12-28T00:00:12.000Z",
    browser: "chrome",
    pages: [
      {
        url: "https://shop.example.com/items/42",
        title: "Checkout Item 42",
        capturedAt: "2026-12-28T00:00:01.000Z",
        forms: [],
        interactiveElements: [],
      },
    ],
    requests: [
      // Static asset (should be excluded)
      {
        id: "r_static",
        source: "cdp",
        method: "GET",
        url: "https://shop.example.com/assets/app.bundle.js",
        resourceType: "script",
        status: 200,
        startedAtMs: 1700000000000,
      },
      // Duplicate pair: pageHook + cdp for same POST within 500ms -> merged into 1 entry
      {
        id: "r_hook",
        source: "pageHook",
        method: "POST",
        url: "https://api.shop.example.com/v1/bookings?api_key=live_secret",
        resourceType: "fetch",
        postData: {
          mimeType: "application/json",
          text: JSON.stringify({ guest_name: "Ada", guests: 2, password: "my-password" }),
        },
        responseBody: JSON.stringify({ ok: true, booking_id: "bk-1", token: "jwt-secret" }),
        responseMimeType: "application/json",
        status: 201,
        startedAtMs: 1700000001000,
        triggeredByStepId: "step_submit",
        pageUrl: "https://shop.example.com/items/42",
      },
      {
        id: "r_cdp",
        source: "cdp",
        method: "POST",
        url: "https://api.shop.example.com/v1/bookings?api_key=live_secret",
        resourceType: "fetch",
        requestHeaders: [
          { name: "Authorization", value: "Bearer top_secret_token" },
          { name: "Cookie", value: "sid=secret_cookie; theme=dark" },
          { name: "Content-Type", value: "application/json" },
        ],
        responseHeaders: [{ name: "content-type", value: "application/json" }],
        status: 201,
        statusText: "Created",
        durationMs: 85,
        startedAtMs: 1700000001050,
      },
    ],
  };

  const merged = mergeCapturedRequests(session.requests);
  assert.equal(merged.length, 2); // static + merged booking POST

  const har = buildHarDocument(session, { redactSecrets: true, excludeStaticAssets: true });
  assert.equal(har.log.version, "1.2");
  assert.equal(har.log.entries.length, 1);

  const entry = har.log.entries[0];
  assert.equal(entry.request.method, "POST");
  assert.equal(entry.request.url, "https://api.shop.example.com/v1/bookings?api_key=%5BREDACTED%5D");
  assert.equal(entry._yaweb.triggeredByStepId, "step_submit");
  assert.deepEqual(entry._yaweb.sources.sort(), ["cdp", "pageHook"]);

  const authHdr = entry.request.headers.find((h) => h.name === "Authorization");
  assert.equal(authHdr.value, "Bearer [REDACTED]");
  const cookieHdr = entry.request.headers.find((h) => h.name === "Cookie");
  assert.equal(cookieHdr.value, "sid=[REDACTED]; theme=[REDACTED]");

  const parsedPost = JSON.parse(entry.request.postData.text);
  assert.equal(parsedPost.guest_name, "Ada");
  assert.equal(parsedPost.guests, 2);
  assert.equal(parsedPost.password, "[REDACTED]");

  const parsedResp = JSON.parse(entry.response.content.text);
  assert.equal(parsedResp.ok, true);
  assert.equal(parsedResp.token, "[REDACTED]");
});

test("coalesces typing interactions, removes redundant focus clicks, and builds yaweb browserPlan steps", () => {
  const raw = [
    { id: "s1", action: "goto", url: "https://shop.test/book", pageUrl: "https://shop.test/book" },
    {
      id: "s2",
      action: "click",
      pageUrl: "https://shop.test/book",
      locator: { strategy: "label", text: "Guest Name" },
    },
    {
      id: "s3",
      action: "fill",
      fieldName: "guest_name",
      label: "Guest Name",
      value: "G",
      pageUrl: "https://shop.test/book",
      locator: { strategy: "label", text: "Guest Name" },
    },
    {
      id: "s4",
      action: "fill",
      fieldName: "guest_name",
      label: "Guest Name",
      value: "Grace Hopper",
      pageUrl: "https://shop.test/book",
      locator: { strategy: "label", text: "Guest Name" },
    },
    {
      id: "s5",
      action: "click",
      pageUrl: "https://shop.test/book",
      locator: { strategy: "role", role: "button", name: "Reserve" },
    },
  ];

  const coalesced = coalesceInteractions(raw);
  assert.equal(coalesced.length, 3); // goto, fill("Grace Hopper"), click("Reserve")
  assert.equal(coalesced[1].action, "fill");
  assert.equal(coalesced[1].value, "Grace Hopper");

  const steps = buildBrowserSteps(coalesced, "https://shop.test/book");
  assert.equal(steps.length, 2);
  assert.deepEqual(steps[0].locator, { strategy: "label", text: "Guest Name" });
  assert.equal(steps[0].value, "{{guest_name}}");
  assert.equal(steps[0].sampleValue, "Grace Hopper");
  assert.deepEqual(steps[1], {
    action: "click",
    locator: { strategy: "role", role: "button", name: "Reserve" },
  });
});

test("buildTraceZip creates a standard PKZIP archive readable by Python zipfile with all 4 artifacts", async () => {
  const session = {
    site: "shop.local",
    actionName: "create_booking",
    startUrl: "http://shop.local/items/42/checkout",
    endUrl: "http://shop.local/bookings/bk-999",
    startedAt: "2026-12-28T00:05:00.000Z",
    endedAt: "2026-12-28T00:05:10.000Z",
    browser: "firefox",
    captureMode: "webRequestFilter+pageHook",
    pages: [
      {
        url: "http://shop.local/items/42/checkout",
        title: "Checkout",
        capturedAt: "2026-12-28T00:05:01.000Z",
        forms: [
          {
            id: "booking-form",
            formKey: "/items/42/checkout|booking-form|POST|/api/bookings",
            action: "/api/bookings",
            method: "POST",
            submitText: "Reserve",
            submitSelector: '[data-testid="submit"]',
            fields: [
              { name: "guest_name", type: "text", label: "Guest Name", required: true, selector: "#guest_name" },
              { name: "guests", type: "number", label: "Guests", required: true, selector: "#guests" },
            ],
          },
        ],
        interactiveElements: [{ tag: "button", role: "button", name: "Reserve", testId: "submit", href: null }],
      },
    ],
    interactions: [
      {
        id: "i1",
        action: "fill",
        fieldName: "guest_name",
        label: "Guest Name",
        value: "Grace Hopper",
        formKey: "/items/42/checkout|booking-form|POST|/api/bookings",
        pageUrl: "http://shop.local/items/42/checkout",
        locator: { strategy: "label", text: "Guest Name" },
      },
      {
        id: "i2",
        action: "click",
        pageUrl: "http://shop.local/items/42/checkout",
        locator: { strategy: "role", role: "button", name: "Reserve" },
      },
    ],
    requests: [
      {
        id: "req_1",
        source: "webRequest",
        method: "POST",
        url: "http://shop.local/api/bookings",
        resourceType: "fetch",
        postData: {
          mimeType: "application/json",
          text: JSON.stringify({ guest_name: "Grace Hopper", guests: 3 }),
        },
        responseMimeType: "application/json",
        responseBody: JSON.stringify({ ok: true, status: "confirmed", booking_id: "bk-999" }),
        status: 201,
        startedAtMs: 1700000002000,
      },
    ],
    verifyHints: [{ kind: "dom_selector_visible", selector: ".confirmation-banner" }],
  };

  const { zipBytes, bundle, filename } = await buildTraceZip(session);
  assert.ok(filename.endsWith(".trace.zip"));
  assert.ok(zipBytes.byteLength > 100);
  assert.equal(bundle.stats.harEntries, 1);
  assert.equal(bundle.stats.verifyHints, 1);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "yaweb-ext-test-"));
  const zipPath = path.join(tmpDir, filename);
  fs.writeFileSync(zipPath, zipBytes);

  try {
    const out = execFileSync(
      "python3",
      [
        "-c",
        `
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1], "r") as zf:
    assert zf.testzip() is None, "CRC check failed"
    names = sorted(zf.namelist())
    assert names == ["accessibility.json", "interactions.json", "metadata.json", "recording.har"], names
    har = json.loads(zf.read("recording.har"))
    acc = json.loads(zf.read("accessibility.json"))
    inter = json.loads(zf.read("interactions.json"))
    meta = json.loads(zf.read("metadata.json"))
    assert har["log"]["version"] == "1.2"
    assert len(har["log"]["entries"]) == 1
    assert len(acc["forms"]) == 1
    assert len(inter["browserPlan"]["steps"]) == 2
    assert meta["site"] == "shop.local"
    print("ZIP_VERIFIED_OK")
`,
        zipPath,
      ],
      { encoding: "utf8" },
    );
    assert.match(out, /ZIP_VERIFIED_OK/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("zip_writer handles both small (stored) and large (deflated) UTF-8 entries", async () => {
  const bytes = await createZipBytes([
    { name: "small.txt", data: "hi" },
    { name: "large-utf8.json", data: JSON.stringify({ msg: "München → Zürich 🚆 ".repeat(120) }) },
  ]);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "yaweb-zip-test-"));
  const p = path.join(tmpDir, "test.zip");
  fs.writeFileSync(p, bytes);
  try {
    const out = execFileSync(
      "python3",
      [
        "-c",
        `
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1], "r") as zf:
    assert zf.testzip() is None
    assert zf.read("small.txt").decode("utf-8") == "hi"
    data = json.loads(zf.read("large-utf8.json").decode("utf-8"))
    assert "München → Zürich" in data["msg"]
    print("OK")
`,
        p,
      ],
      { encoding: "utf8" },
    );
    assert.match(out, /OK/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("build script generates valid Chrome and Firefox MV3 bundles and packages", () => {
  execFileSync("node", [path.join(EXT_ROOT, "scripts/build.mjs")], { encoding: "utf8" });

  const chromeManifest = JSON.parse(
    fs.readFileSync(path.join(EXT_ROOT, "dist/chrome/manifest.json"), "utf8"),
  );
  const firefoxManifest = JSON.parse(
    fs.readFileSync(path.join(EXT_ROOT, "dist/firefox/manifest.json"), "utf8"),
  );

  assert.equal(chromeManifest.manifest_version, 3);
  assert.equal(chromeManifest.background.service_worker, "background.js");
  assert.ok(chromeManifest.permissions.includes("debugger"));
  assert.ok(!chromeManifest.permissions.includes("webRequestBlocking"));

  assert.equal(firefoxManifest.manifest_version, 3);
  assert.deepEqual(firefoxManifest.background.scripts, ["background.js"]);
  assert.ok(firefoxManifest.browser_specific_settings.gecko.id);
  assert.ok(firefoxManifest.permissions.includes("webRequestBlocking"));
  assert.ok(!firefoxManifest.permissions.includes("debugger"));

  assert.ok(fs.existsSync(path.join(EXT_ROOT, "dist/yaweb-recorder-chrome.zip")));
  assert.ok(fs.existsSync(path.join(EXT_ROOT, "dist/yaweb-recorder-firefox.xpi")));
});

test("multi-site session extracts per-site summaries, supports site filtering, and embeds per-site sub-bundles in .trace.zip", async () => {
  const multiSession = {
    multiSite: true,
    site: "shop.alpha.test",
    startUrl: "https://shop.alpha.test/checkout",
    endUrl: "https://pay.beta.test/confirm",
    startedAt: "2027-01-01T23:00:00.000Z",
    endedAt: "2027-01-01T23:01:00.000Z",
    browser: "chrome",
    captureMode: "cdp+pageHook",
    pages: [
      {
        url: "https://shop.alpha.test/checkout",
        site: "shop.alpha.test",
        tabId: 10,
        title: "Alpha Checkout",
        capturedAt: "2027-01-01T23:00:01.000Z",
        forms: [
          {
            id: "checkout-form",
            action: "/api/orders",
            method: "POST",
            submitText: "Continue",
            fields: [{ name: "sku", type: "text", value: "SKU-1", selector: "#sku" }],
          },
        ],
        interactiveElements: [],
      },
      {
        url: "https://pay.beta.test/confirm",
        site: "pay.beta.test",
        tabId: 11,
        title: "Beta Payment",
        capturedAt: "2027-01-01T23:00:30.000Z",
        forms: [
          {
            id: "pay-form",
            action: "/api/pay",
            method: "POST",
            submitText: "Pay Now",
            fields: [{ name: "amount", type: "number", value: "49", selector: "#amount" }],
          },
        ],
        interactiveElements: [],
      },
    ],
    interactions: [
      {
        id: "s1",
        action: "click",
        site: "shop.alpha.test",
        tabId: 10,
        pageUrl: "https://shop.alpha.test/checkout",
        locator: { strategy: "role", role: "button", name: "Continue" },
      },
      {
        id: "s2",
        action: "click",
        site: "pay.beta.test",
        tabId: 11,
        pageUrl: "https://pay.beta.test/confirm",
        locator: { strategy: "role", role: "button", name: "Pay Now" },
      },
    ],
    requests: [
      {
        id: "r1",
        source: "cdp",
        tabId: 10,
        site: "shop.alpha.test",
        pageUrl: "https://shop.alpha.test/checkout",
        method: "POST",
        url: "https://api.alpha.test/orders",
        resourceType: "fetch",
        postData: { mimeType: "application/json", text: JSON.stringify({ sku: "SKU-1" }) },
        responseMimeType: "application/json",
        responseBody: JSON.stringify({ ok: true, order_id: "ord-1" }),
        status: 201,
        startedAtMs: 1700000010000,
      },
      {
        id: "r2",
        source: "cdp",
        tabId: 11,
        site: "pay.beta.test",
        pageUrl: "https://pay.beta.test/confirm",
        method: "POST",
        url: "https://pay.beta.test/api/pay",
        resourceType: "fetch",
        postData: { mimeType: "application/json", text: JSON.stringify({ amount: 49 }) },
        responseMimeType: "application/json",
        responseBody: JSON.stringify({ ok: true, paid: true }),
        status: 200,
        startedAtMs: 1700000020000,
      },
    ],
    verifyHints: [
      { kind: "dom_selector_visible", selector: ".paid-ok", site: "pay.beta.test", pageUrl: "https://pay.beta.test/confirm" },
    ],
  };

  const sites = extractCapturedSites(multiSession);
  assert.deepEqual(
    sites.map((s) => s.site),
    ["shop.alpha.test", "pay.beta.test"],
  );
  assert.equal(sites[0].requests, 1);
  assert.equal(sites[1].requests, 1);

  // Per-site filtered view isolates beta cleanly
  const betaScoped = filterSessionBySite(multiSession, "pay.beta.test");
  assert.equal(betaScoped.pages.length, 1);
  assert.equal(betaScoped.requests.length, 1);
  assert.equal(betaScoped.requests[0].url, "https://pay.beta.test/api/pay");
  assert.equal(betaScoped.interactions.length, 1);
  assert.equal(betaScoped.verifyHints.length, 1);

  const betaBundle = buildTraceBundle(multiSession, { filterSite: "pay.beta.test" });
  assert.equal(betaBundle.metadata.site, "pay.beta.test");
  assert.equal(betaBundle.metadata.multiSite, false);
  assert.equal(betaBundle.har.log.entries.length, 1);
  assert.equal(betaBundle.accessibility.forms.length, 1);

  // Combined multi-site ZIP contains top-level combined files + per-site sub-bundles
  const { zipBytes, bundle, filename } = await buildTraceZip(multiSession);
  assert.match(filename, /^multi-site-2sites-/);
  assert.equal(bundle.metadata.multiSite, true);
  assert.deepEqual(bundle.metadata.sites, ["shop.alpha.test", "pay.beta.test"]);
  assert.equal(bundle.har.log.entries.length, 2);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "yaweb-multi-zip-"));
  const zipPath = path.join(tmpDir, filename);
  fs.writeFileSync(zipPath, zipBytes);
  try {
    const out = execFileSync(
      "python3",
      [
        "-c",
        `
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1], "r") as zf:
    assert zf.testzip() is None
    names = zf.namelist()
    # Top-level files come FIRST so single-trace compilers read them first
    assert names[:4] == ["recording.har", "accessibility.json", "interactions.json", "metadata.json"], names[:4]
    assert "sites/shop.alpha.test/recording.har" in names
    assert "sites/pay.beta.test/recording.har" in names
    meta = json.loads(zf.read("metadata.json"))
    assert meta["multiSite"] is True
    assert meta["sites"] == ["shop.alpha.test", "pay.beta.test"]
    alpha_har = json.loads(zf.read("sites/shop.alpha.test/recording.har"))
    beta_har = json.loads(zf.read("sites/pay.beta.test/recording.har"))
    assert len(alpha_har["log"]["entries"]) == 1
    assert len(beta_har["log"]["entries"]) == 1
    print("MULTI_ZIP_OK")
`,
        zipPath,
      ],
      { encoding: "utf8" },
    );
    assert.match(out, /MULTI_ZIP_OK/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
