export function isInspectableTabUrl(rawUrl: string | undefined): {
  supported: boolean;
  host: string;
  origin: string | null;
} {
  if (!rawUrl) return { supported: false, host: "", origin: null };
  try {
    const url = new URL(rawUrl);
    if (!["http:", "https:"].includes(url.protocol)) {
      return { supported: false, host: url.protocol, origin: null };
    }
    return { supported: true, host: url.host, origin: url.origin };
  } catch {
    return { supported: false, host: "", origin: null };
  }
}
