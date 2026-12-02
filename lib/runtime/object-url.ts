/**
 * Tracks temporary Object URLs and ensures deterministic revocation on
 * replacement, cancellation, navigation, or panel/popup disposal.
 */
export class ObjectUrlRegistry {
  private readonly active = new Set<string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private disposed = false;

  create(blob: Blob): string {
    const url = URL.createObjectURL(blob);
    if (this.disposed) {
      URL.revokeObjectURL(url);
      throw new Error("disposed");
    }
    this.active.add(url);
    return url;
  }

  revoke(url: string | null | undefined): void {
    if (!url) return;
    const timer = this.timers.get(url);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(url);
    }
    if (this.active.delete(url)) {
      URL.revokeObjectURL(url);
    }
  }

  scheduleRevoke(url: string, delayMs: number): void {
    if (this.disposed) {
      this.revoke(url);
      return;
    }
    this.active.add(url);
    const existing = this.timers.get(url);
    if (existing !== undefined) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(url);
      this.revoke(url);
    }, delayMs);
    this.timers.set(url, timer);
  }

  size(): number {
    return this.active.size;
  }

  clear(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const url of this.active) {
      URL.revokeObjectURL(url);
    }
    this.active.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
  }
}
