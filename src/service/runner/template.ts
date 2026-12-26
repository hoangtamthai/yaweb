import { InputValidationError } from "../../utils/error.js";

const PLACEHOLDER_RE = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
const EXACT_PLACEHOLDER_RE = /^\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}$/;

function lookupParam(
  params: Record<string, unknown>,
  keyPath: string,
): unknown {
  if (keyPath in params) {
    return params[keyPath];
  }
  const parts = keyPath.split(".");
  let cursor: unknown = params;
  for (const part of parts) {
    if (cursor !== null && typeof cursor === "object" && part in cursor) {
      cursor = (cursor as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cursor;
}

export function interpolateString(
  template: string,
  params: Record<string, unknown>,
  options?: { encodeUriComponent?: boolean },
): string {
  return template.replace(PLACEHOLDER_RE, (_match, rawKey: string) => {
    const val = lookupParam(params, rawKey);
    if (val === undefined || val === null) {
      throw new InputValidationError(
        `Missing template parameter "{{${rawKey}}}"`,
      );
    }
    const str = typeof val === "object" ? JSON.stringify(val) : String(val);
    return options?.encodeUriComponent ? encodeURIComponent(str) : str;
  });
}

export function interpolateUrl(
  templateUrl: string,
  params: Record<string, unknown>,
): string {
  // If the entire URL is a placeholder, do not URI-encode protocol/slashes
  if (EXACT_PLACEHOLDER_RE.test(templateUrl.trim())) {
    return interpolateString(templateUrl, params, { encodeUriComponent: false });
  }
  return interpolateString(templateUrl, params, { encodeUriComponent: true });
}

export function interpolateJsonValue(
  template: unknown,
  params: Record<string, unknown>,
): unknown {
  if (typeof template === "string") {
    const exactMatch = EXACT_PLACEHOLDER_RE.exec(template);
    if (exactMatch?.[1]) {
      const val = lookupParam(params, exactMatch[1]);
      if (val === undefined) {
        throw new InputValidationError(
          `Missing template parameter "{{${exactMatch[1]}}}"`,
        );
      }
      return val;
    }
    return interpolateString(template, params, { encodeUriComponent: false });
  }

  if (Array.isArray(template)) {
    return template.map((item) => interpolateJsonValue(item, params));
  }

  if (template !== null && typeof template === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(template as Record<string, unknown>)) {
      out[k] = interpolateJsonValue(v, params);
    }
    return out;
  }

  return template;
}

export function resolveJsonPath(
  data: unknown,
  rawPath: string,
): { found: boolean; value: unknown } {
  const normalized = rawPath.trim().replace(/^\$\.?/, "");
  if (!normalized) {
    return { found: data !== undefined, value: data };
  }

  const tokens: Array<string | number> = [];
  const tokenRe = /([^.[\]]+)|\[(\d+)\]/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(normalized)) !== null) {
    if (match[1] !== undefined) {
      tokens.push(match[1]);
    } else if (match[2] !== undefined) {
      tokens.push(Number(match[2]));
    }
  }

  let current: unknown = data;
  for (const token of tokens) {
    if (typeof token === "number") {
      if (!Array.isArray(current) || token < 0 || token >= current.length) {
        return { found: false, value: undefined };
      }
      current = current[token];
    } else {
      if (
        current === null ||
        typeof current !== "object" ||
        !(token in (current as Record<string, unknown>))
      ) {
        return { found: false, value: undefined };
      }
      current = (current as Record<string, unknown>)[token];
    }
  }

  return { found: true, value: current };
}
