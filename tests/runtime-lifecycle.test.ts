import { afterEach, describe, expect, it, vi } from "vitest";
import { validatedImageBlob } from "../lib/assets/content";
import {
  isWithinRasterBounds,
  parseRasterDimensions,
} from "../lib/assets/dimensions";
import {
  createAssetSessionBudget,
  SessionResourceBudget,
  sanitizeUrlForDiagnostics,
} from "../lib/runtime/budget";
import { ObjectUrlRegistry } from "../lib/runtime/object-url";
describe("Phase 1: Session-wide resource budgets & pre-decode raster bounds (#33)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reserves and commits a complete 32 MiB media body in asset sessions", () => {
    const budget = createAssetSessionBudget();
    const mediaBytes = 32 * 1024 * 1024;
    const reservation = budget.reserveRead("media", mediaBytes);
    expect(reservation).not.toBeNull();
    expect(budget.reserveRead("other", 1)).toBeNull();
    expect(budget.commit("media", 24 * 1024 * 1024, "original")).toBe(true);
    reservation?.release();
    expect(budget.snapshot().retainedBytes).toBe(24 * 1024 * 1024);
    expect(budget.reserveRead("oversized", mediaBytes + 1)).toBeNull();
    expect(
      new SessionResourceBudget().reserveRead("media", mediaBytes),
    ).toBeNull();
  });

  it("enforces concurrent pending reservations and LRU eviction", () => {
    const budget = new SessionResourceBudget({
      maxCacheBytes: 1000,
      maxPendingBytes: 600,
      maxConcurrentReads: 2,
    });
    const r1 = budget.reserveRead("a", 400);
    expect(r1).not.toBeNull();
    // Second concurrent read exceeding pending budget (400 + 300 > 600) is blocked
    expect(budget.reserveRead("b", 300)).toBeNull();
    // Within pending budget (400 + 200 <= 600) succeeds
    const r2 = budget.reserveRead("b", 200);
    expect(r2).not.toBeNull();
    // Max concurrent reads (2) reached
    expect(budget.reserveRead("c", 50)).toBeNull();

    r1?.release();
    r2?.release();

    const evicted: string[] = [];
    expect(
      budget.commit("a", 600, "original", { onEvict: () => evicted.push("a") }),
    ).toBe(true);
    expect(
      budget.commit("b", 500, "original", { onEvict: () => evicted.push("b") }),
    ).toBe(true);
    // "a" should have been evicted to fit "b" within 1000 bytes
    expect(evicted).toEqual(["a"]);
    expect(budget.snapshot().retainedBytes).toBe(500);
  });


  it("parses raster dimensions pre-decode and rejects decompression bombs before Image.decode", () => {
    // 20000 x 20000 PNG IHDR (400 MP > 40 MP cap)
    const bombPng = new Uint8Array(24);
    bombPng.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
    bombPng.set([0, 0, 0, 13, 73, 72, 68, 82], 8); // IHDR
    const dv = new DataView(bombPng.buffer);
    dv.setUint32(16, 20000, false);
    dv.setUint32(20, 20000, false);

    const dims = parseRasterDimensions(bombPng, "png");
    expect(dims).toEqual({ width: 20000, height: 20000 });
    expect(dims ? isWithinRasterBounds(dims) : true).toBe(false);
    expect(() => validatedImageBlob(bombPng, "png")).toThrow();

    // Valid 1x1 PNG passes pre-decode check
    const okPng = Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      ),
      (c) => c.charCodeAt(0),
    );
    const okDims = parseRasterDimensions(okPng, "png");
    expect(okDims).toEqual({ width: 1, height: 1, animated: false });
    expect(okDims ? isWithinRasterBounds(okDims) : false).toBe(true);
    expect(validatedImageBlob(okPng, "png").type).toBe("image/png");
  });

  it("tracks and revokes Object URLs on dispose and sanitizes diagnostic URLs", () => {
    const revoked: string[] = [];
    let counter = 0;
    const createSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockImplementation(() => `blob:test/${++counter}`);
    const revokeSpy = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation((u: string) => {
        revoked.push(u);
      });

    const registry = new ObjectUrlRegistry();
    const u1 = registry.create(new Blob(["a"]));
    const u2 = registry.create(new Blob(["b"]));
    expect(registry.size()).toBe(2);
    registry.revoke(u1);
    expect(revoked).toEqual([u1]);
    registry.dispose();
    expect(revoked).toEqual([u1, u2]);
    expect(registry.size()).toBe(0);

    createSpy.mockRestore();
    revokeSpy.mockRestore();

    expect(
      sanitizeUrlForDiagnostics(
        "https://user:pass@cdn.example.test/img.png?token=secret#frag",
      ),
    ).toBe("https://cdn.example.test/img.png");
  });
});
