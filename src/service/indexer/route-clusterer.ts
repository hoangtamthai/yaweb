const STATIC_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".css",
  ".map",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".mp4",
  ".webm",
  ".mp3",
]);

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INT_RE = /^\d+$/;
const LONG_HEX_RE = /^[0-9a-f]{16,}$/i;
const TOKEN_WITH_DIGIT_RE = /^(?=.*\d)(?=.*[a-zA-Z])[a-zA-Z0-9_-]{8,}$/;

export interface ParameterizedPath {
  pattern: string;
  paramNames: string[];
  params: Record<string, string>;
}

export interface RouteCluster {
  pattern: string;
  sampleUrl: string;
  paramNames: string[];
  hitCount: number;
}

export function isStaticAssetUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const lower = parsed.pathname.toLowerCase();
    for (const ext of STATIC_EXTENSIONS) {
      if (lower.endsWith(ext)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function singularize(word: string): string {
  const clean = word.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (clean.endsWith("ies") && clean.length > 4) {
    return `${clean.slice(0, -3)}y`;
  }
  if (clean.endsWith("s") && clean.length > 2 && !clean.endsWith("ss")) {
    return clean.slice(0, -1);
  }
  return clean || "item";
}

function isDynamicSegment(segment: string): boolean {
  return (
    UUID_RE.test(segment) ||
    INT_RE.test(segment) ||
    LONG_HEX_RE.test(segment) ||
    TOKEN_WITH_DIGIT_RE.test(segment)
  );
}

export function parameterizePath(pathname: string): ParameterizedPath {
  const rawSegments = pathname.split("/").filter(Boolean);
  if (rawSegments.length === 0) {
    return { pattern: "/", paramNames: [], params: {} };
  }

  const dynamicIndices: number[] = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i]!;
    if (isDynamicSegment(seg)) {
      dynamicIndices.push(i);
    }
  }

  const usedNames = new Set<string>();
  const paramNames: string[] = [];
  const params: Record<string, string> = {};

  const mapped = rawSegments.map((seg, idx) => {
    if (!dynamicIndices.includes(idx)) {
      return seg;
    }

    let paramName = "id";
    if (dynamicIndices.length > 1) {
      const prev = idx > 0 ? rawSegments[idx - 1] : undefined;
      if (prev && !isDynamicSegment(prev)) {
        paramName = `${singularize(prev)}_id`;
      } else {
        paramName = `id_${idx}`;
      }
    }

    let uniqueName = paramName;
    let suffix = 2;
    while (usedNames.has(uniqueName)) {
      uniqueName = `${paramName}_${suffix++}`;
    }

    usedNames.add(uniqueName);
    paramNames.push(uniqueName);
    params[uniqueName] = decodeURIComponent(seg);
    return `{${uniqueName}}`;
  });

  return {
    pattern: `/${mapped.join("/")}`,
    paramNames,
    params,
  };
}

export function clusterUrlsToRouteTemplates(
  urls: string[],
  targetDomain?: string,
): RouteCluster[] {
  const normalizedTarget = targetDomain?.trim().toLowerCase();
  const parsedEntries: Array<{ url: string; segments: string[]; pattern: string; paramNames: string[] }> = [];

  for (const rawUrl of urls) {
    if (isStaticAssetUrl(rawUrl)) continue;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    if (
      normalizedTarget &&
      parsed.hostname.toLowerCase() !== normalizedTarget &&
      parsed.host.toLowerCase() !== normalizedTarget
    ) {
      continue;
    }

    const parameterized = parameterizePath(parsed.pathname);
    parsedEntries.push({
      url: rawUrl,
      segments: parameterized.pattern.split("/").filter(Boolean),
      pattern: parameterized.pattern,
      paramNames: parameterized.paramNames,
    });
  }

  // Generalize slug segments when >= 2 URLs share identical surrounding segments at the same length
  const byLength = new Map<number, typeof parsedEntries>();
  for (const entry of parsedEntries) {
    const group = byLength.get(entry.segments.length) ?? [];
    group.push(entry);
    byLength.set(entry.segments.length, group);
  }

  for (const [len, entries] of byLength.entries()) {
    if (len === 0 || entries.length < 2) continue;
    for (let pos = 0; pos < len; pos++) {
      const siblingGroups = new Map<string, Set<string>>();
      for (const e of entries) {
        const key = e.segments
          .map((s, idx) => (idx === pos ? "*" : s))
          .join("/");
        const vals = siblingGroups.get(key) ?? new Set<string>();
        const seg = e.segments[pos]!;
        if (!seg.startsWith("{")) {
          vals.add(seg);
        }
        siblingGroups.set(key, vals);
      }

      for (const [wildcardKey, values] of siblingGroups.entries()) {
        // Require >= 3 distinct non-trivial slugs at a non-root position to collapse into {slug}
        if (pos > 0 && values.size >= 3) {
          const prevSeg = entries[0]?.segments[pos - 1];
          const paramName =
            prevSeg && !prevSeg.startsWith("{")
              ? `${singularize(prevSeg)}_slug`
              : "slug";
          for (const e of entries) {
            const key = e.segments
              .map((s, idx) => (idx === pos ? "*" : s))
              .join("/");
            if (key === wildcardKey) {
              e.segments[pos] = `{${paramName}}`;
              e.pattern = `/${e.segments.join("/")}`;
              if (!e.paramNames.includes(paramName)) {
                e.paramNames.push(paramName);
              }
            }
          }
        }
      }
    }
  }

  const clusters = new Map<string, RouteCluster>();
  for (const entry of parsedEntries) {
    const existing = clusters.get(entry.pattern);
    if (existing) {
      existing.hitCount += 1;
    } else {
      clusters.set(entry.pattern, {
        pattern: entry.pattern,
        sampleUrl: entry.url,
        paramNames: [...entry.paramNames],
        hitCount: 1,
      });
    }
  }

  return Array.from(clusters.values()).sort((a, b) =>
    a.pattern.localeCompare(b.pattern),
  );
}
