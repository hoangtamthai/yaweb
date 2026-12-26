import type { AuthType, HttpExecutionPlan } from "../../lib/manifest-schema.js";
import { DEFAULT_USER_AGENT } from "../../utils/constant.js";
import { decryptVaultSecret } from "../../utils/crypto.js";
import { ENV } from "../../utils/env.js";
import { interpolateJsonValue, interpolateString, interpolateUrl } from "./template.js";

export interface AuthCredentials {
  apiKey?: string | undefined;
  apiKeyHeader?: string | undefined;
  bearerToken?: string | undefined;
  encryptedCookie?: string | undefined;
  cookie?: string | undefined;
}

export interface HttpExecutionResult {
  ok: boolean;
  status?: number | undefined;
  finalUrl: string;
  headers: Record<string, string>;
  json?: unknown;
  text: string;
  error?: string | undefined;
}

export async function executeHttpPlan(
  plan: HttpExecutionPlan,
  input: Record<string, unknown>,
  options?: {
    authType?: AuthType | undefined;
    credentials?: AuthCredentials | undefined;
    defaultTimeoutMs?: number | undefined;
  },
): Promise<HttpExecutionResult> {
  const renderedUrl = interpolateUrl(plan.url, input);
  const urlObj = new URL(renderedUrl);

  if (plan.query) {
    for (const [k, rawVal] of Object.entries(plan.query)) {
      const val =
        typeof rawVal === "string"
          ? interpolateString(rawVal, input, { encodeUriComponent: false })
          : String(rawVal);
      urlObj.searchParams.set(k, val);
    }
  }

  const headers: Record<string, string> = {
    "User-Agent": DEFAULT_USER_AGENT,
  };

  if (plan.headers) {
    for (const [k, v] of Object.entries(plan.headers)) {
      headers[k] = interpolateString(v, input, { encodeUriComponent: false });
    }
  }

  // Inject site credentials if provided
  const creds = options?.credentials;
  if (creds) {
    if (options?.authType === "api_key" && creds.apiKey) {
      headers[creds.apiKeyHeader ?? "X-API-Key"] = creds.apiKey;
    } else if (options?.authType === "oauth" && creds.bearerToken) {
      headers.Authorization = `Bearer ${creds.bearerToken}`;
    } else if (options?.authType === "cookie_vault") {
      const cookieVal = creds.encryptedCookie
        ? decryptVaultSecret(creds.encryptedCookie)
        : creds.cookie;
      if (cookieVal) {
        headers.Cookie = cookieVal;
      }
    }
  }

  let bodyPayload: string | undefined;
  if (
    plan.body !== undefined &&
    plan.method !== "GET" &&
    plan.method !== "HEAD"
  ) {
    const renderedBody = interpolateJsonValue(plan.body, input);
    const contentType = plan.contentType ?? "json";

    if (contentType === "json") {
      headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
      bodyPayload = JSON.stringify(renderedBody);
    } else if (contentType === "form") {
      headers["Content-Type"] =
        headers["Content-Type"] ?? "application/x-www-form-urlencoded";
      const usp = new URLSearchParams();
      if (renderedBody && typeof renderedBody === "object") {
        for (const [k, v] of Object.entries(
          renderedBody as Record<string, unknown>,
        )) {
          usp.set(k, String(v ?? ""));
        }
      }
      bodyPayload = usp.toString();
    } else {
      headers["Content-Type"] = headers["Content-Type"] ?? "text/plain";
      bodyPayload = String(renderedBody ?? "");
    }
  }

  const timeoutMs =
    plan.timeoutMs ?? options?.defaultTimeoutMs ?? ENV.EXECUTION_TIMEOUT_MS;

  try {
    const response = await fetch(urlObj.toString(), {
      method: plan.method,
      headers,
      ...(bodyPayload !== undefined ? { body: bodyPayload } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const text = await response.text();
    const respHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      respHeaders[key] = value;
    });

    let json: unknown;
    const respCt = (response.headers.get("content-type") ?? "").toLowerCase();
    if (
      respCt.includes("json") ||
      text.trim().startsWith("{") ||
      text.trim().startsWith("[")
    ) {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }

    return {
      ok: response.ok,
      status: response.status,
      finalUrl: response.url || urlObj.toString(),
      headers: respHeaders,
      json,
      text,
    };
  } catch (err) {
    return {
      ok: false,
      finalUrl: urlObj.toString(),
      headers: {},
      text: "",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
