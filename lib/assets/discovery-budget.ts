// Metadata admission is independent of binary read, preview and OPFS budgets.
export const MAX_DISCOVERY_ASSETS = 1000;
export const MAX_DISCOVERY_URL_CHARS = 524288;
const MAX_SESSION_IDENTITIES = 4096;
const MAX_SESSION_IDENTITY_CHARS = 2 * 1024 * 1024;

/** Retain admission history so rejected URLs cannot be retried indefinitely. */
export class DiscoveryIdentityBudget {
  private readonly identities = new Set<string>();
  private chars = 0;

  admit(url: string): boolean {
    if (this.identities.has(url)) return true;
    if (
      this.identities.size >= MAX_SESSION_IDENTITIES ||
      this.chars + url.length > MAX_SESSION_IDENTITY_CHARS
    )
      return false;
    this.identities.add(url);
    this.chars += url.length;
    return true;
  }

  clear(): void {
    this.identities.clear();
    this.chars = 0;
  }
}
