// Metadata admission is independent of binary read, preview and OPFS budgets.
// Absolute record ceiling is only a backstop; estimated metadata is primary.
export const MAX_DISCOVERY_ASSETS = 4096;
export const MAX_DISCOVERY_URL_CHARS = 524288;
export const MAX_DISCOVERY_METADATA_BYTES = 2 * 1024 * 1024;
const RECORD_BYTES = 512;
const MAX_SESSION_IDENTITY_BYTES = 4 * 1024 * 1024;

export function discoveryMetadataFits(
  count: number,
  urlChars: number,
): boolean {
  return (
    count <= MAX_DISCOVERY_ASSETS &&
    urlChars <= MAX_DISCOVERY_URL_CHARS &&
    count * RECORD_BYTES + urlChars * 2 <= MAX_DISCOVERY_METADATA_BYTES
  );
}

/** Retain admission history so rejected URLs cannot be retried indefinitely. */
export class DiscoveryIdentityBudget {
  private readonly identities = new Set<string>();
  private estimatedBytes = 0;

  admit(url: string): boolean {
    if (this.identities.has(url)) return true;
    const bytes = RECORD_BYTES + url.length * 2;
    if (
      this.identities.size >= MAX_DISCOVERY_ASSETS ||
      this.estimatedBytes + bytes > MAX_SESSION_IDENTITY_BYTES
    )
      return false;
    this.identities.add(url);
    this.estimatedBytes += bytes;
    return true;
  }

  clear(): void {
    this.identities.clear();
    this.estimatedBytes = 0;
  }
}
