import AdmZip from "adm-zip";
import crypto from "node:crypto";
import fs from "node:fs";
import type { DatabaseHandle } from "../../db/client.js";
import { openDatabase } from "../../db/client.js";
import {
  getNextManifestVersion,
  insertActionManifest,
  upsertRouteTemplate,
  upsertSite,
} from "../../db/queries.js";
import type { ESite, ERouteTemplate } from "../../db/schema/index.js";
import {
  validateManifest,
  type ActionManifest,
  type ExecutionPlan,
  type HttpExecutionPlan,
  type InputSchema,
  type JsonSchemaProperty,
  type PlaywrightExecutionPlan,
  type PlaywrightLocator,
  type PlaywrightStep,
  type SideEffect,
  type VerifyRules,
} from "../../lib/manifest-schema.js";
import { IndexerError } from "../../utils/error.js";
import { Logger } from "../../utils/logger.js";
import type {
  AccessibilitySnapshot,
  CapturedForm,
  RecordMetadata,
} from "./recorder.js";
import {
  clusterUrlsToRouteTemplates,
  isStaticAssetUrl,
  parameterizePath,
} from "./route-clusterer.js";

const logger = new Logger("COMPIL");

export interface HarHeader {
  name: string;
  value: string;
}

export interface HarEntry {
  request: {
    method: string;
    url: string;
    headers?: HarHeader[];
    queryString?: Array<{ name: string; value: string }>;
    postData?: {
      mimeType?: string;
      text?: string;
      params?: Array<{ name: string; value?: string }>;
    };
  };
  response: {
    status: number;
    headers?: HarHeader[];
    content?: {
      mimeType?: string;
      text?: string;
      encoding?: string;
    };
  };
}

export interface HarDocument {
  log: {
    entries: HarEntry[];
  };
}

export interface CompileTraceOptions {
  tracePath: string;
  site?: string | undefined;
  actionName?: string | undefined;
  compileAll?: boolean | undefined;
  dbHandle?: DatabaseHandle | undefined;
  databasePath?: string | undefined;
}

export interface CompileTraceResult {
  site: ESite;
  routeTemplates: ERouteTemplate[];
  manifests: ActionManifest[];
}

export function inferJsonSchemaProperty(value: unknown): JsonSchemaProperty {
  if (typeof value === "boolean") {
    return { type: "boolean", default: value };
  }
  if (typeof value === "number") {
    return Number.isInteger(value)
      ? { type: "integer", default: value }
      : { type: "number", default: value };
  }
  if (Array.isArray(value)) {
    const first = value[0];
    return {
      type: "array",
      items: first !== undefined ? inferJsonSchemaProperty(first) : { type: "string" },
    };
  }
  if (value !== null && typeof value === "object") {
    const properties: Record<string, JsonSchemaProperty> = {};
    const required: string[] = [];
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      properties[k] = inferJsonSchemaProperty(v);
      required.push(k);
    }
    return {
      type: "object",
      properties,
      required,
    };
  }
  return {
    type: "string",
    default: value === null || value === undefined ? "" : String(value),
  };
}

function sanitizeActionName(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);
  if (!cleaned || !/^[a-z]/.test(cleaned)) {
    return `action_${cleaned || "default"}`;
  }
  return cleaned.length < 2 ? `${cleaned}_action` : cleaned;
}

function deriveActionName(method: string, pattern: string): string {
  const verbMap: Record<string, string> = {
    GET: "get",
    HEAD: "check",
    POST: "create",
    PUT: "update",
    PATCH: "update",
    DELETE: "delete",
  };
  const verb = verbMap[method.toUpperCase()] ?? "run";
  const staticSegments = pattern
    .split("/")
    .filter((s) => s && !s.startsWith("{") && s !== "api" && !/^v\d+$/.test(s));
  const noun = staticSegments.slice(-2).join("_") || "resource";
  return sanitizeActionName(`${verb}_${noun}`);
}

function inferSideEffect(method: string, urlOrAction: string): SideEffect {
  const upper = method.toUpperCase();
  if (upper === "GET" || upper === "HEAD") {
    return "read";
  }
  const lower = urlOrAction.toLowerCase();
  if (
    upper === "DELETE" ||
    /(charge|pay|payment|purchase|checkout|transfer|delete|destroy|remove)/.test(
      lower,
    )
  ) {
    return "write_irreversible";
  }
  return "write_reversible";
}

function getHeaderValue(headers: HarHeader[] | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  return headers.find((h) => h.name.toLowerCase() === target)?.value;
}

function parseHarBody(entry: HarEntry): {
  contentType: "json" | "form" | "text" | undefined;
  parsed: Record<string, unknown> | undefined;
} {
  const postData = entry.request.postData;
  if (!postData) return { contentType: undefined, parsed: undefined };

  const mime = (postData.mimeType ?? "").toLowerCase();
  if (mime.includes("json") || (postData.text && postData.text.trim().startsWith("{"))) {
    try {
      const obj = JSON.parse(postData.text ?? "{}");
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        return { contentType: "json", parsed: obj as Record<string, unknown> };
      }
    } catch {
      // fall through
    }
  }

  if (mime.includes("x-www-form-urlencoded")) {
    const record: Record<string, unknown> = {};
    if (postData.params && postData.params.length > 0) {
      for (const p of postData.params) {
        record[p.name] = p.value ?? "";
      }
    } else if (postData.text) {
      const usp = new URLSearchParams(postData.text);
      for (const [k, v] of usp.entries()) {
        record[k] = v;
      }
    }
    return { contentType: "form", parsed: record };
  }

  return { contentType: "text", parsed: undefined };
}

function parseResponseJson(entry: HarEntry): unknown {
  const content = entry.response.content;
  if (!content?.text) return undefined;
  const mime = (content.mimeType ?? "").toLowerCase();
  if (!mime.includes("json") && !content.text.trim().startsWith("{")) {
    return undefined;
  }
  try {
    const raw =
      content.encoding === "base64"
        ? Buffer.from(content.text, "base64").toString("utf8")
        : content.text;
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function templatizeJsonBody(
  obj: Record<string, unknown>,
  properties: Record<string, JsonSchemaProperty>,
  required: Set<string>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    const paramKey = sanitizeActionName(key);
    properties[paramKey] = inferJsonSchemaProperty(value);
    required.add(paramKey);
    result[key] = `{{${paramKey}}}`;
  }
  return result;
}

function buildPlaywrightPlanFromForm(
  form: CapturedForm,
  pageUrl: string,
): { plan: PlaywrightExecutionPlan; inputSchema: InputSchema; verifyRules: VerifyRules } {
  const properties: Record<string, JsonSchemaProperty> = {};
  const required: string[] = [];
  const steps: PlaywrightStep[] = [];

  for (const field of form.fields) {
    const paramKey = sanitizeActionName(field.name);
    const propType: JsonSchemaProperty["type"] =
      field.type === "number"
        ? "number"
        : field.type === "checkbox"
          ? "boolean"
          : "string";
    properties[paramKey] = {
      type: propType,
      description: field.label ?? field.placeholder ?? field.name,
      ...(field.value ? { default: propType === "number" ? Number(field.value) : field.value } : {}),
      ...(field.options && field.options.length > 0 ? { enum: field.options } : {}),
    };
    if (field.required) {
      required.push(paramKey);
    }

    const locator: PlaywrightLocator = field.testId
      ? { strategy: "testid", testId: field.testId }
      : field.label
        ? { strategy: "label", text: field.label }
        : field.placeholder
          ? { strategy: "placeholder", text: field.placeholder }
          : { strategy: "css", selector: field.selector };

    if (field.type === "select") {
      steps.push({ action: "select", locator, value: `{{${paramKey}}}` });
    } else {
      steps.push({ action: "fill", locator, value: `{{${paramKey}}}` });
    }
  }

  if (form.submitSelector || form.submitText) {
    const submitLocator: PlaywrightLocator = form.submitText
      ? { strategy: "role", role: "button", name: form.submitText }
      : { strategy: "css", selector: form.submitSelector! };
    steps.push({ action: "click", locator: submitLocator });
  }

  const parsedPage = new URL(pageUrl);
  return {
    plan: {
      kind: "playwright",
      url: pageUrl,
      steps,
      timeoutMs: 15000,
    },
    inputSchema: {
      type: "object",
      description: `Submit form (${form.action}) on ${parsedPage.hostname}`,
      properties,
      ...(required.length > 0 ? { required } : {}),
    },
    verifyRules: [
      {
        kind: "url_matches",
        pattern: parsedPage.origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      },
    ],
  };
}

function loadTraceArtifacts(tracePath: string): {
  har: HarDocument | null;
  accessibility: AccessibilitySnapshot | null;
  metadata: RecordMetadata | null;
} {
  if (!fs.existsSync(tracePath)) {
    throw new IndexerError(`Trace file not found: ${tracePath}`);
  }

  const lower = tracePath.toLowerCase();
  if (lower.endsWith(".har") || lower.endsWith(".json")) {
    const parsed = JSON.parse(fs.readFileSync(tracePath, "utf8")) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      "log" in parsed &&
      Array.isArray((parsed as HarDocument).log?.entries)
    ) {
      return { har: parsed as HarDocument, accessibility: null, metadata: null };
    }
    throw new IndexerError(`JSON file is not a valid HAR document: ${tracePath}`);
  }

  const zip = new AdmZip(tracePath);
  const entries = zip.getEntries();

  let har: HarDocument | null = null;
  let accessibility: AccessibilitySnapshot | null = null;
  let metadata: RecordMetadata | null = null;

  for (const entry of entries) {
    const name = entry.entryName.toLowerCase();
    if (name.endsWith(".har")) {
      har = JSON.parse(entry.getData().toString("utf8")) as HarDocument;
    } else if (name.endsWith("accessibility.json")) {
      accessibility = JSON.parse(
        entry.getData().toString("utf8"),
      ) as AccessibilitySnapshot;
    } else if (name.endsWith("metadata.json")) {
      metadata = JSON.parse(entry.getData().toString("utf8")) as RecordMetadata;
    } else if (!har && name.endsWith(".network")) {
      // Fallback: parse Playwright native trace.network NDJSON lines
      const lines = entry
        .getData()
        .toString("utf8")
        .split("\n")
        .filter(Boolean);
      const networkEntries: HarEntry[] = [];
      for (const line of lines) {
        try {
          const event = JSON.parse(line) as {
            type?: string;
            snapshot?: HarEntry;
          };
          if (event.type === "resource-snapshot" && event.snapshot?.request) {
            networkEntries.push(event.snapshot);
          }
        } catch {
          // ignore malformed line
        }
      }
      if (networkEntries.length > 0) {
        har = { log: { entries: networkEntries } };
      }
    }
  }

  return { har, accessibility, metadata };
}

function buildVerifyRulesFromHar(entry: HarEntry): VerifyRules {
  const rules: VerifyRules = [
    {
      kind: "http_status",
      expected: entry.response.status >= 200 && entry.response.status < 400
        ? entry.response.status
        : 200,
    },
  ];

  const respJson = parseResponseJson(entry);
  if (respJson && typeof respJson === "object" && !Array.isArray(respJson)) {
    const obj = respJson as Record<string, unknown>;
    for (const key of ["ok", "success", "status", "confirmed"]) {
      const val = obj[key];
      if (
        typeof val === "boolean" ||
        typeof val === "string" ||
        typeof val === "number"
      ) {
        rules.push({
          kind: "json_path_equals",
          path: `$.${key}`,
          expected: val,
        });
        break;
      }
    }
  }

  return rules;
}

function compileHarEntryToDraft(
  entry: HarEntry,
  accessibility: AccessibilitySnapshot | null,
  actionNameOverride?: string,
): {
  actionName: string;
  sideEffect: SideEffect;
  requiresAuth: boolean;
  inputSchema: InputSchema;
  executionPlan: HttpExecutionPlan;
  verifyRules: VerifyRules;
} {
  const parsedUrl = new URL(entry.request.url);
  const paramPath = parameterizePath(parsedUrl.pathname);

  const properties: Record<string, JsonSchemaProperty> = {};
  const required = new Set<string>();

  // 1. Path parameters
  let templatePath = paramPath.pattern;
  for (const [paramKey, sampleValue] of Object.entries(paramPath.params)) {
    properties[paramKey] = {
      type: /^\d+$/.test(sampleValue) ? "string" : "string",
      description: `Path parameter ${paramKey}`,
      default: sampleValue,
    };
    required.add(paramKey);
    templatePath = templatePath.replace(`{${paramKey}}`, `{{${paramKey}}}`);
  }

  // 2. Query parameters
  const queryTemplate: Record<string, string> = {};
  for (const [key, value] of parsedUrl.searchParams.entries()) {
    const paramKey = sanitizeActionName(key);
    properties[paramKey] = inferJsonSchemaProperty(value);
    queryTemplate[key] = `{{${paramKey}}}`;
  }

  // 3. Body payload
  const { contentType, parsed: bodyObj } = parseHarBody(entry);
  let bodyTemplate: Record<string, unknown> | undefined;
  if (bodyObj) {
    bodyTemplate = templatizeJsonBody(bodyObj, properties, required);
  }

  // 4. Auth detection
  const authHeader =
    getHeaderValue(entry.request.headers, "authorization") ??
    getHeaderValue(entry.request.headers, "x-api-key") ??
    getHeaderValue(entry.request.headers, "cookie");
  const requiresAuth = Boolean(authHeader);

  // 5. Optional Playwright fallback from matching captured form
  let fallback: PlaywrightExecutionPlan | undefined;
  if (accessibility && accessibility.forms.length > 0) {
    const matchingForm =
      accessibility.forms.find((f) => {
        try {
          const resolved = new URL(f.action, accessibility.url);
          return resolved.pathname === parsedUrl.pathname;
        } catch {
          return false;
        }
      }) ?? (entry.request.method !== "GET" ? accessibility.forms[0] : undefined);

    if (matchingForm) {
      fallback = buildPlaywrightPlanFromForm(matchingForm, accessibility.url).plan;
    }
  }

  const method = (
    ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].includes(
      entry.request.method.toUpperCase(),
    )
      ? entry.request.method.toUpperCase()
      : "GET"
  ) as HttpExecutionPlan["method"];

  const actionName = actionNameOverride
    ? sanitizeActionName(actionNameOverride)
    : deriveActionName(method, paramPath.pattern);

  const executionPlan: HttpExecutionPlan = {
    kind: "http",
    method,
    url: `${parsedUrl.origin}${templatePath}`,
    headers: { Accept: "application/json" },
    ...(Object.keys(queryTemplate).length > 0 ? { query: queryTemplate } : {}),
    ...(contentType ? { contentType } : {}),
    ...(bodyTemplate ? { body: bodyTemplate } : {}),
    timeoutMs: 15000,
    ...(fallback ? { fallback } : {}),
  };

  const inputSchema: InputSchema = {
    type: "object",
    description: `${method} ${paramPath.pattern} on ${parsedUrl.hostname}`,
    properties,
    ...(required.size > 0 ? { required: Array.from(required) } : {}),
  };

  return {
    actionName,
    sideEffect: inferSideEffect(method, `${parsedUrl.pathname} ${actionName}`),
    requiresAuth,
    inputSchema,
    executionPlan,
    verifyRules: buildVerifyRulesFromHar(entry),
  };
}

export function compileTrace(options: CompileTraceOptions): CompileTraceResult {
  const { har, accessibility, metadata } = loadTraceArtifacts(options.tracePath);
  const harEntries = har?.log.entries ?? [];

  const nonStaticEntries = harEntries.filter(
    (e) =>
      e.request?.url &&
      !isStaticAssetUrl(e.request.url) &&
      (e.request.url.startsWith("http://") ||
        e.request.url.startsWith("https://")),
  );

  // Determine target domain
  let domain = options.site?.trim().toLowerCase() ?? metadata?.site?.trim().toLowerCase();
  if (!domain && accessibility?.url) {
    domain = new URL(accessibility.url).hostname.toLowerCase();
  }
  if (!domain && nonStaticEntries[0]) {
    domain = new URL(nonStaticEntries[0].request.url).hostname.toLowerCase();
  }
  if (!domain) {
    throw new IndexerError(
      "Could not determine target site domain from trace. Pass --site <domain>.",
    );
  }

  const owned = !options.dbHandle;
  const handle = options.dbHandle ?? openDatabase(options.databasePath);

  try {
    const site = upsertSite(handle, {
      id: crypto.randomUUID(),
      domain,
      displayName: domain,
      authType: "none",
      status: "active",
    });

    // Cluster all captured URLs for this domain into route_templates
    const allUrls = [
      ...nonStaticEntries.map((e) => e.request.url),
      ...(accessibility?.url ? [accessibility.url] : []),
    ];
    const clusters = clusterUrlsToRouteTemplates(allUrls, domain);
    const savedRoutes: ERouteTemplate[] = [];
    for (const cluster of clusters) {
      const route = upsertRouteTemplate(handle, {
        siteId: site.id,
        pattern: cluster.pattern,
        sampleUrl: cluster.sampleUrl,
        requiresAuth: false,
      });
      savedRoutes.push(route);
    }

    // Score and prioritize candidate HAR entries for manifest compilation
    const domainEntries = nonStaticEntries.filter((e) => {
      try {
        const u = new URL(e.request.url);
        return (
          u.hostname.toLowerCase() === domain ||
          u.host.toLowerCase() === domain
        );
      } catch {
        return false;
      }
    });

    const scoredCandidates = domainEntries
      .map((entry) => {
        const method = entry.request.method.toUpperCase();
        const respMime = (entry.response.content?.mimeType ?? "").toLowerCase();
        const isJson = respMime.includes("json");
        const isMutation = ["POST", "PUT", "PATCH", "DELETE"].includes(method);
        const isOk = entry.response.status >= 200 && entry.response.status < 400;
        let score = 0;
        if (isMutation) score += 40;
        if (isJson) score += 30;
        if (entry.request.postData?.text) score += 20;
        if (isOk) score += 10;
        return { entry, score };
      })
      .sort((a, b) => b.score - a.score);

    // Deduplicate by (method + route template)
    const uniqueCandidates: HarEntry[] = [];
    const seenKeys = new Set<string>();
    for (const { entry } of scoredCandidates) {
      const u = new URL(entry.request.url);
      const pattern = parameterizePath(u.pathname).pattern;
      const key = `${entry.request.method.toUpperCase()}:${pattern}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        uniqueCandidates.push(entry);
      }
    }

    const manifests: ActionManifest[] = [];
    const toCompile = options.compileAll
      ? uniqueCandidates
      : uniqueCandidates.slice(0, 1);

    if (toCompile.length > 0) {
      for (let i = 0; i < toCompile.length; i++) {
        const entry = toCompile[i]!;
        const draft = compileHarEntryToDraft(
          entry,
          accessibility,
          i === 0 ? options.actionName : undefined,
        );
        const version = getNextManifestVersion(handle, site.id, draft.actionName);

        const candidateObj = {
          id: crypto.randomUUID(),
          site_id: site.id,
          action_name: draft.actionName,
          version,
          side_effect: draft.sideEffect,
          requires_auth: draft.requiresAuth,
          status: "draft" as const,
          input_schema: draft.inputSchema,
          execution_plan: draft.executionPlan as ExecutionPlan,
          verify_rules: draft.verifyRules,
          drift_score: 0,
        };

        const validation = validateManifest(candidateObj);
        if (!validation.success) {
          throw new IndexerError(
            `Compiled draft manifest failed validation: ${validation.errors.join("; ")}`,
          );
        }

        const saved = insertActionManifest(handle, candidateObj);
        manifests.push(saved);
        logger.log(
          `Compiled draft manifest: ${site.domain}.${saved.action_name} v${saved.version} (${saved.id})`,
        );
      }
    } else if (accessibility && accessibility.forms.length > 0) {
      // Fallback: synthesize Playwright manifest directly from captured form
      const form = accessibility.forms[0]!;
      const built = buildPlaywrightPlanFromForm(form, accessibility.url);
      const actionName = options.actionName
        ? sanitizeActionName(options.actionName)
        : deriveActionName(form.method, form.action);
      const version = getNextManifestVersion(handle, site.id, actionName);

      const saved = insertActionManifest(handle, {
        id: crypto.randomUUID(),
        site_id: site.id,
        action_name: actionName,
        version,
        side_effect: inferSideEffect(form.method, actionName),
        requires_auth: false,
        status: "draft",
        input_schema: built.inputSchema,
        execution_plan: built.plan,
        verify_rules: built.verifyRules,
        drift_score: 0,
      });
      manifests.push(saved);
      logger.log(
        `Compiled form Playwright draft manifest: ${site.domain}.${saved.action_name} v${saved.version}`,
      );
    } else {
      throw new IndexerError(
        `No compilable HTTP requests or HTML forms found in trace: ${options.tracePath}`,
      );
    }

    return {
      site,
      routeTemplates: savedRoutes,
      manifests,
    };
  } finally {
    if (owned) {
      handle.close();
    }
  }
}
