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
  return url ? `${url.protocol}//${url.hostname}/*` : null;
}
