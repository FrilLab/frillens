import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validatedImageBlob } from "../lib/assets/content";
import {
  isWithinRasterBounds,
  parseRasterDimensions,
} from "../lib/assets/dimensions";
import { createGpuSession } from "../lib/gpu/devtools";
import {
  createAssetSessionBudget,
  SessionResourceBudget,
  sanitizeUrlForDiagnostics,
} from "../lib/runtime/budget";
import {
  buildTransactionalInstallExpression,
  buildTransactionalUninstallExpression,
} from "../lib/runtime/instrumentation";
import { ObjectUrlRegistry } from "../lib/runtime/object-url";
import {
  MAX_SHADER_BYTES,
  MAX_SHADER_TOTAL_BYTES,
} from "../lib/shaders/analyze";
import {
  createShaderSession,
  type ShaderCandidate,
} from "../lib/shaders/devtools";

const DOCUMENT_INFO_QUERY =
  "({ timeOrigin: performance.timeOrigin, origin: location.origin })";

describe("Phase 1: Transactional instrumentation (#31)", () => {
  let dom: JSDOM;

  beforeEach(() => {
    vi.useFakeTimers();
    dom = new JSDOM("<!doctype html><html><body></body></html>", {
      runScripts: "dangerously",
    });
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("preserves descriptors, receiver, args, returns, exceptions, and third-party wrappers", () => {
    class FakeGL {
      calls: unknown[][] = [];
      drawArrays(mode: number, first: number, count: number) {
        if (count < 0) throw new RangeError("bad count");
        this.calls.push([this, mode, first, count]);
        return count * 2;
      }
    }
    const origFn = FakeGL.prototype.drawArrays;
    const origDesc = Object.getOwnPropertyDescriptor(
      FakeGL.prototype,
      "drawArrays",
    );
    (dom.window as unknown as Record<string, unknown>).FakeGL = FakeGL;

    const observed: number[] = [];
    (dom.window as unknown as Record<string, unknown>).__observed = observed;

    const installExpr = buildTransactionalInstallExpression({
      globalKey: "__test_hook__",
      token: "tok-1",
      ttlMs: 10000,
      setupBody: `
        wrapMethod(window.FakeGL.prototype, "drawArrays", {
          after(_ctx, args, res) {
            window.__observed.push(res);
          }
        });
      `,
    });
    const res = dom.window.eval(installExpr) as { ok: boolean };
    expect(res.ok).toBe(true);

    const gl = new FakeGL();
    expect(gl.drawArrays(4, 0, 3)).toBe(6);
    expect(observed).toEqual([6]);
    expect(gl.calls[0]?.[0]).toBe(gl);
    expect(() => gl.drawArrays(4, 0, -1)).toThrow(RangeError);
    expect(observed).toEqual([6]);

    // Third-party wraps on top of our wrapper
    const frilWrapper = FakeGL.prototype.drawArrays;
    const thirdParty = function (
      this: FakeGL,
      mode: number,
      first: number,
      count: number,
    ) {
      return frilWrapper.call(this, mode, first, count) + 1;
    };
    FakeGL.prototype.drawArrays = thirdParty;

    // Teardown must NOT overwrite thirdParty, and must deactivate frilWrapper
    dom.window.eval(
      buildTransactionalUninstallExpression("__test_hook__", "tok-1"),
    );
    expect(FakeGL.prototype.drawArrays).toBe(thirdParty);
    expect(gl.drawArrays(4, 0, 5)).toBe(11);
    expect(observed).toEqual([6]); // FrilLens closure deactivated

    // Now test clean restoration when FrilLens is still top-most
    FakeGL.prototype.drawArrays = origFn;
    dom.window.eval(
      buildTransactionalInstallExpression({
        globalKey: "__test_hook__",
        token: "tok-2",
        ttlMs: 10000,
        setupBody: `wrapMethod(window.FakeGL.prototype, "drawArrays", {});`,
      }),
    );
    expect(FakeGL.prototype.drawArrays).not.toBe(origFn);
    dom.window.eval(
      buildTransactionalUninstallExpression("__test_hook__", "tok-2"),
    );
    expect(FakeGL.prototype.drawArrays).toBe(origFn);
    expect(
      Object.getOwnPropertyDescriptor(FakeGL.prototype, "drawArrays"),
    ).toEqual(origDesc);
  });

  it("rolls back partial installation on exception and refuses non-configurable targets", () => {
    class PartialTarget {
      a() {
        return 1;
      }
      b() {
        return 2;
      }
    }
    const origA = PartialTarget.prototype.a;
    (dom.window as unknown as Record<string, unknown>).PartialTarget =
      PartialTarget;

    const failRes = dom.window.eval(
      buildTransactionalInstallExpression({
        globalKey: "__test_hook__",
        token: "tok-fail",
        ttlMs: 5000,
        setupBody: `
          wrapMethod(window.PartialTarget.prototype, "a", {});
          throw new Error("mid-install boom");
        `,
      }),
    ) as { ok: boolean; reason?: string };

    expect(failRes.ok).toBe(false);
    expect(failRes.reason).toBe("install_error");
    expect(PartialTarget.prototype.a).toBe(origA);
    expect(
      (dom.window as unknown as Record<string, unknown>).__test_hook__,
    ).toBeUndefined();

    // Non-configurable descriptor cannot be hooked
    Object.defineProperty(PartialTarget.prototype, "locked", {
      value: () => 3,
      configurable: false,
    });
    const blockedRes = dom.window.eval(
      buildTransactionalInstallExpression({
        globalKey: "__test_hook__",
        token: "tok-locked",
        ttlMs: 5000,
        setupBody: `wrapMethod(window.PartialTarget.prototype, "locked", {});`,
      }),
    ) as { ok: boolean; reason?: string };
    expect(blockedRes.ok).toBe(false);
    expect(blockedRes.reason).toBe("blocked_or_unsupported");
  });

  it("prevents old TTL and wrong tokens from tearing down newer instrumentation", () => {
    class Target {
      fn() {
        return 1;
      }
    }
    (dom.window as unknown as Record<string, unknown>).Target = Target;

    dom.window.eval(
      buildTransactionalInstallExpression({
        globalKey: "__test_hook__",
        token: "tok-old",
        ttlMs: 1000,
        setupBody: `wrapMethod(window.Target.prototype, "fn", {});`,
      }),
    );
    // Mismatched uninstall does nothing
    const mismatch = dom.window.eval(
      buildTransactionalUninstallExpression("__test_hook__", "tok-other"),
    ) as { removed: boolean };
    expect(mismatch.removed).toBe(false);

    // Uninstall tok-old, install tok-new with longer TTL
    dom.window.eval(
      buildTransactionalUninstallExpression("__test_hook__", "tok-old"),
    );
    dom.window.eval(
      buildTransactionalInstallExpression({
        globalKey: "__test_hook__",
        token: "tok-new",
        ttlMs: 10000,
        setupBody: `wrapMethod(window.Target.prototype, "fn", {});`,
      }),
    );
    vi.advanceTimersByTime(2000);
    const hookState = (
      dom.window as unknown as Record<
        string,
        { active?: boolean; token?: string }
      >
    ).__test_hook__;
    expect(hookState?.active).toBe(true);
    expect(hookState?.token).toBe("tok-new");

    // Advances past tok-new TTL -> cleans up
    vi.advanceTimersByTime(9000);
    expect(
      (dom.window as unknown as Record<string, unknown>).__test_hook__,
    ).toBeUndefined();
  });

  it("rolls back delayed Shader runtime hook if session stops before eval resolves", async () => {
    const navListeners = new Set<() => void>();
    const reqListeners = new Set<(e: unknown) => void>();
    let pendingInstallCb: ((r: unknown, e: unknown) => void) | null = null;
    const setPending = (cb: (r: unknown, e: unknown) => void) => {
      pendingInstallCb = cb;
    };
    const evalCalls: string[] = [];

    vi.stubGlobal("chrome", {
      devtools: {
        inspectedWindow: {
          eval: vi.fn((expr: string, cb: (r: unknown, e: unknown) => void) => {
            evalCalls.push(expr);
            if (expr.includes("timeOrigin")) {
              cb({ timeOrigin: 1000 }, undefined);
            } else if (expr.includes("querySelectorAll")) {
              cb([], undefined);
            } else if (expr.includes("shaderSource")) {
              setPending(cb);
            } else {
              cb({ ok: true }, undefined);
            }
          }),
        },
        network: {
          getHAR: vi.fn((cb: (log: { entries: unknown[] }) => void) =>
            cb({ entries: [] }),
          ),
          onRequestFinished: {
            addListener: (fn: (e: unknown) => void) => reqListeners.add(fn),
            removeListener: (fn: (e: unknown) => void) =>
              reqListeners.delete(fn),
          },
          onNavigated: {
            addListener: (fn: () => void) => navListeners.add(fn),
            removeListener: (fn: () => void) => navListeners.delete(fn),
          },
        },
      },
    });

    const hookStates: boolean[] = [];
    const session = createShaderSession(
      () => {},
      () => {},
      (enabled) => hookStates.push(enabled),
    );
    session.start();

    const installPromise = session.setRuntimeHook(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(pendingInstallCb).not.toBeNull();

    // Stop before install resolves!
    session.stop();
    const cb = pendingInstallCb as ((r: unknown, e: unknown) => void) | null;
    cb?.({ ok: true, token: "ignored", installedCount: 1 }, undefined);
    const result = await installPromise;
    expect(result).toBe(false);
    expect(hookStates.includes(true)).toBe(false);
    expect(evalCalls.some((c) => c.includes("hook.uninstall"))).toBe(true);
    session.dispose();
  });
});

describe("Phase 1: rAF cancellation and stale callbacks (#32)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("ignores stale DOM scan callback and does not clear newer scan timer", async () => {
    vi.useFakeTimers();
    const { createInspectionSession } = await import("../lib/assets/devtools");
    const dom = new JSDOM("<!doctype html><html><body></body></html>");
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("DOMParser", dom.window.DOMParser);
    vi.stubGlobal("XMLSerializer", dom.window.XMLSerializer);

    const scanCallbacks: ((r: unknown, e: unknown) => void)[] = [];
    vi.stubGlobal("chrome", {
      devtools: {
        inspectedWindow: {
          eval: vi.fn((expr: string, cb: (r: unknown, e: unknown) => void) => {
            if (expr === DOCUMENT_INFO_QUERY) {
              cb(
                { timeOrigin: 1000, origin: "https://example.test" },
                undefined,
              );
            } else {
              scanCallbacks.push(cb);
            }
          }),
        },
        network: {
          getHAR: vi.fn((cb: (log: { entries: unknown[] }) => void) =>
            cb({ entries: [] }),
          ),
          onRequestFinished: {
            addListener: () => {},
            removeListener: () => {},
          },
          onNavigated: { addListener: () => {}, removeListener: () => {} },
        },
      },
    });

    let assets: unknown[] = [];
    const session = createInspectionSession(
      (list) => {
        assets = list;
      },
      () => {},
    );
    session.start();
    expect(scanCallbacks).toHaveLength(1);

    // Timeout the first scan at 10s
    vi.advanceTimersByTime(10000);
    // Start a second scan
    session.scan();
    expect(scanCallbacks).toHaveLength(2);

    // Late callback from first scan arrives with an asset -> must be ignored!
    scanCallbacks[0]?.(
      {
        urls: [{ url: "https://example.test/stale.png", source: "dom" }],
        svgs: [],
      },
      undefined,
    );
    expect(assets).toHaveLength(0);

    // Second scan completes normally
    scanCallbacks[1]?.(
      {
        urls: [{ url: "https://example.test/fresh.png", source: "dom" }],
        svgs: [],
      },
      undefined,
    );
    expect(assets).toHaveLength(1);
    session.dispose();
  });

  it("cancels page-side rAF timing when GPU session clears mid-measurement", async () => {
    vi.useFakeTimers();
    const dom = new JSDOM("<!doctype html><html><body></body></html>", {
      runScripts: "dangerously",
    });
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    let rafSeq = 0;
    const cancelSpy = vi.fn((id: number) => {
      rafCallbacks.delete(id);
    });
    (dom.window as unknown as Record<string, unknown>).requestAnimationFrame = (
      cb: FrameRequestCallback,
    ) => {
      const id = ++rafSeq;
      rafCallbacks.set(id, cb);
      return id;
    };
    (dom.window as unknown as Record<string, unknown>).cancelAnimationFrame =
      cancelSpy;

    const evalMock = vi.fn(
      (expr: string, cb: (r: unknown, e: unknown) => void) => {
        try {
          cb(dom.window.eval(expr), undefined);
        } catch (err) {
          cb(undefined, err);
        }
      },
    );
    const navListeners = new Set<() => void>();
    vi.stubGlobal("chrome", {
      devtools: {
        inspectedWindow: { eval: evalMock },
        network: {
          onNavigated: {
            addListener: (fn: () => void) => navListeners.add(fn),
            removeListener: (fn: () => void) => navListeners.delete(fn),
          },
        },
      },
    });

    const session = createGpuSession(
      () => {},
      () => {},
    );
    const measurePromise = session.measureTiming();
    await vi.advanceTimersByTimeAsync(0);
    expect(rafCallbacks.size).toBe(1);

    session.clear();
    await measurePromise;
    expect(cancelSpy).toHaveBeenCalled();
    expect(rafCallbacks.size).toBe(0);
    expect(
      (dom.window as unknown as Record<string, unknown>)
        .__frillens_raf_timing__,
    ).toBeUndefined();
    session.dispose();
  });
});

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
    expect(budget.commit("media", 24 * 1024 * 1024, "original")).toBe(
      true,
    );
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

  it("enforces MAX_SHADER_TOTAL_BYTES across network shader reads", async () => {
    const bigShader = `// ${"x".repeat(MAX_SHADER_BYTES - 10)}`;
    const readerCalls = new Map<string, (c: string, e: string) => void>();
    let idx = 0;
    const entries = Array.from({ length: 10 }, (_, i) => ({
      request: { method: "GET", url: `https://example.test/s${i}.vert` },
      response: {
        status: 200,
        content: { mimeType: "application/glsl", size: bigShader.length },
      },
      startedDateTime: new Date(1000).toISOString(),
      getContent: (cb: (c: string, e: string) => void) => {
        readerCalls.set(`s${idx++}`, cb);
        cb(bigShader, "");
      },
    }));

    vi.stubGlobal("chrome", {
      devtools: {
        inspectedWindow: {
          eval: vi.fn((expr: string, cb: (r: unknown, e: unknown) => void) => {
            if (expr.includes("timeOrigin"))
              cb({ timeOrigin: 1000 }, undefined);
            else cb([], undefined);
          }),
        },
        network: {
          getHAR: vi.fn((cb: (log: { entries: unknown[] }) => void) =>
            cb({ entries }),
          ),
          onRequestFinished: {
            addListener: () => {},
            removeListener: () => {},
          },
          onNavigated: {
            addListener: () => {},
            removeListener: () => {},
          },
        },
      },
    });

    let list: ShaderCandidate[] = [];
    const session = createShaderSession(
      (next) => {
        list = next;
      },
      () => {},
      () => {},
    );
    session.start();
    expect(list).toHaveLength(10);

    // Concurrent reads of 10 * ~256 KiB = 2.5 MiB > MAX_SHADER_TOTAL_BYTES (2 MiB)
    // Some concurrent reads will be rejected by pending reservation or budget eviction!
    const results = await Promise.allSettled(list.map((c) => session.read(c)));
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    expect(fulfilled.length * bigShader.length).toBeLessThanOrEqual(
      MAX_SHADER_TOTAL_BYTES,
    );
    session.dispose();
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
    expect(dims).toEqual({ width: 20000, height: 20000, animated: false });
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
