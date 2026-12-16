const EXACT_HOST_PATTERN =
  /^(https?):\/\/((?:\[[0-9a-fA-F:]+\])|(?:[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*))\/\*$/;

export function httpUrl(value: unknown): URL | null {
  if (typeof value !== "string" || value.length > 8192) return null;
  try {
    const url = new URL(value);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    ) {
      return null;
    }
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

export function hostPermissionPattern(value: string): string | null {
  const url = httpUrl(value);
  if (!url) return null;
  const pattern = `${url.protocol}//${url.hostname}/*`;
  return isExactHostPermissionPattern(pattern) ? pattern : null;
}

/** Accept only exact `http://host/*` or `https://host/*` patterns (no wildcards, paths, queries, or credentials). */
export function isExactHostPermissionPattern(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 512) return false;
  const match = EXACT_HOST_PATTERN.exec(value);
  if (!match) return false;
  const hostname = match[2];
  if (!hostname || hostname.includes("*")) return false;
  try {
    const parsed = new URL(`${match[1]}://${hostname}/`);
    return (
      `${parsed.protocol}//${parsed.hostname}/*` === value.toLowerCase() ||
      `${parsed.protocol}//${parsed.hostname}/*` === value
    );
  } catch {
    return false;
  }
}

/** Derive a safe readable host label from a validated exact host pattern, never exposing paths or query strings. */
export function formatHostPatternLabel(
  pattern: string,
  includeScheme = false,
): string {
  if (!isExactHostPermissionPattern(pattern)) return "";
  const url = new URL(pattern.slice(0, -1));
  return includeScheme ? `${url.protocol}//${url.hostname}` : url.hostname;
}

export function hostPatternOrigin(pattern: string): string | null {
  if (!isExactHostPermissionPattern(pattern)) return null;
  const url = new URL(pattern.slice(0, -1));
  return `${url.protocol}//${url.hostname}`;
}
