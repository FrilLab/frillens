import { describe, expect, it } from "vitest";
import { createFrameSessionRegistry } from "../lib/runtime/frame-session-registry";
import type { QuickDocumentScope } from "../lib/runtime/quick-operation";

const GEN_A = "a".repeat(32);
const GEN_B = "b".repeat(32);
const GEN_C = "c".repeat(32);

function parentScope(
  overrides: Partial<QuickDocumentScope> = {},
): QuickDocumentScope {
  return {
    tabId: 10,
    windowId: 1,
    documentId: "top-doc-1",
    origin: "https://parent.example.test",
    href: "https://parent.example.test/watch",
    generation: GEN_A,
    ...overrides,
  };
}

describe("Independent Frame Session Registry (#163)", () => {
  it("binds child frame sessions to parent document scope and disposes all on parent navigation", () => {
    const registry = createFrameSessionRegistry();
    registry.reconcileParent(parentScope());

    const frame1 = {
      tabId: 10,
      windowId: 1,
      frameId: 5,
      documentId: "child-doc-5",
      origin: "https://embed.example.test",
      generation: GEN_A,
    };
    const signal = registry.registerFrame(frame1, "explicitly_consented", 1000);
    expect(signal).not.toBeNull();
    expect(signal?.aborted).toBe(false);
    expect(registry.isCurrentFrame(frame1)).toBe(true);

    expect(
      registry.recordDiagnostic(
        frame1,
        {
          diagnosticId: "media-1",
          category: "video",
          playbackKind: "potential_mse",
          transportKind: "http",
          accessState: "unresolved",
          isProtected: false,
        },
        1100,
      ),
    ).toBe(true);
    expect(registry.snapshot()?.frames).toHaveLength(1);

    // Parent navigates to a new document -> child signal aborted and diagnostics cleared
    registry.reconcileParent(parentScope({ documentId: "top-doc-2" }));
    expect(signal?.aborted).toBe(true);
    expect(registry.isCurrentFrame(frame1)).toBe(false);
    expect(registry.snapshot()?.frames).toHaveLength(0);
    expect(registry.snapshot()?.budget.retainedDiagnostics).toBe(0);
  });

  it("aborts prior work and discards stale diagnostics when a child frame navigates", () => {
    const registry = createFrameSessionRegistry();
    registry.reconcileParent(parentScope());

    const first = {
      tabId: 10,
      windowId: 1,
      frameId: 2,
      documentId: "child-doc-v1",
      origin: "https://player.example.test",
      generation: GEN_A,
    };
    const firstSignal = registry.registerFrame(
      first,
      "same_origin_observed",
      1000,
    );
    registry.recordDiagnostic(
      first,
      {
        diagnosticId: "media-old",
        category: "video",
        playbackKind: "native",
        transportKind: "http",
        accessState: "observed",
        isProtected: false,
      },
      1050,
    );

    const navigated = {
      ...first,
      documentId: "child-doc-v2",
      generation: GEN_B,
    };
    const nextSignal = registry.registerFrame(
      navigated,
      "same_origin_observed",
      2000,
    );

    expect(firstSignal?.aborted).toBe(true);
    expect(nextSignal?.aborted).toBe(false);
    expect(registry.isCurrentFrame(first)).toBe(false);
    expect(registry.isCurrentFrame(navigated)).toBe(true);
    // Stale write from previous document is rejected
    expect(
      registry.recordDiagnostic(
        first,
        {
          diagnosticId: "media-stale",
          category: "video",
          playbackKind: "native",
          transportKind: "http",
          accessState: "observed",
          isProtected: false,
        },
        2100,
      ),
    ).toBe(false);
    expect(registry.snapshot()?.frames[0]?.diagnostics).toHaveLength(0);
  });

  it("revokes only frames belonging to a revoked origin and aborts their tasks", () => {
    const registry = createFrameSessionRegistry();
    registry.reconcileParent(parentScope());

    const frameA = {
      tabId: 10,
      windowId: 1,
      frameId: 2,
      documentId: "doc-a",
      origin: "https://a.example.test",
      generation: GEN_A,
    };
    const frameB = {
      tabId: 10,
      windowId: 1,
      frameId: 3,
      documentId: "doc-b",
      origin: "https://b.example.test",
      generation: GEN_B,
    };
    const sigA = registry.registerFrame(frameA, "explicitly_consented", 1000);
    const sigB = registry.registerFrame(frameB, "explicitly_consented", 1000);

    expect(registry.revokeOrigin("https://a.example.test")).toBe(1);
    expect(sigA?.aborted).toBe(true);
    expect(sigB?.aborted).toBe(false);
    expect(registry.snapshot()?.frames).toHaveLength(1);
    expect(registry.snapshot()?.frames[0]?.identity.frameId).toBe(3);
  });

  it("enforces shared tab-level frame, diagnostic, metadata-byte, and concurrency budgets", async () => {
    const registry = createFrameSessionRegistry({
      maxFrames: 2,
      maxDiagnostics: 2,
      maxMetadataBytes: 256,
      maxConcurrentTasks: 1,
    });
    registry.reconcileParent(parentScope());

    const f1 = {
      tabId: 10,
      windowId: 1,
      frameId: 1,
      documentId: "d1",
      origin: "https://parent.example.test",
      generation: GEN_A,
    };
    const f2 = {
      tabId: 10,
      windowId: 1,
      frameId: 2,
      documentId: "d2",
      origin: "https://parent.example.test",
      generation: GEN_B,
    };
    const f3 = {
      tabId: 10,
      windowId: 1,
      frameId: 3,
      documentId: "d3",
      origin: "https://parent.example.test",
      generation: GEN_C,
    };

    expect(
      registry.registerFrame(f1, "same_origin_observed", 1000),
    ).not.toBeNull();
    expect(
      registry.registerFrame(f2, "same_origin_observed", 1000),
    ).not.toBeNull();
    // 3rd frame exceeds shared tab cap
    expect(registry.registerFrame(f3, "same_origin_observed", 1000)).toBeNull();

    // Rejects raw URLs in diagnosticId (privacy invariant)
    expect(
      registry.recordDiagnostic(
        f1,
        {
          diagnosticId: "https://secret.example.test/video.mp4?token=abc",
          category: "video",
          playbackKind: "native",
          transportKind: "http",
          accessState: "observed",
          isProtected: false,
        },
        1000,
      ),
    ).toBe(false);

    // Shared diagnostic count cap (2 across both frames combined)
    expect(
      registry.recordDiagnostic(
        f1,
        {
          diagnosticId: "m1",
          category: "video",
          playbackKind: "native",
          transportKind: "http",
          accessState: "observed",
          isProtected: false,
        },
        1000,
      ),
    ).toBe(true);
    expect(
      registry.recordDiagnostic(
        f2,
        {
          diagnosticId: "m2",
          category: "audio",
          playbackKind: "native",
          transportKind: "http",
          accessState: "observed",
          isProtected: false,
        },
        1000,
      ),
    ).toBe(true);
    expect(
      registry.recordDiagnostic(
        f2,
        {
          diagnosticId: "m3",
          category: "video",
          playbackKind: "native",
          transportKind: "http",
          accessState: "observed",
          isProtected: false,
        },
        1000,
      ),
    ).toBe(false);

    // Shared task concurrency cap (1 across all frames)
    let releaseTask!: () => void;
    const p1 = registry.runBoundedTask(
      f1,
      () =>
        new Promise<string>((resolve) => {
          releaseTask = () => resolve("done");
        }),
    );
    const p2 = registry.runBoundedTask(f2, async () => "blocked-by-budget");
    expect(await p2).toBeNull();
    releaseTask();
    expect(await p1).toBe("done");
  });

  it("prunes expired frame observations and preserves protection monotonicity", () => {
    const registry = createFrameSessionRegistry({
      observationLifetimeMs: 5_000,
    });
    registry.reconcileParent(parentScope());

    const f1 = {
      tabId: 10,
      windowId: 1,
      frameId: 4,
      documentId: "d4",
      origin: "https://parent.example.test",
      generation: GEN_A,
    };
    const sig = registry.registerFrame(f1, "same_origin_observed", 1000);
    registry.recordDiagnostic(
      f1,
      {
        diagnosticId: "m-protected",
        category: "video",
        playbackKind: "confirmed_mse",
        transportKind: "http",
        accessState: "protected",
        isProtected: true,
      },
      1500,
    );
    // Attempt to downgrade protection
    registry.recordDiagnostic(
      f1,
      {
        diagnosticId: "m-protected",
        category: "video",
        playbackKind: "confirmed_mse",
        transportKind: "http",
        accessState: "observed",
        isProtected: false,
      },
      1600,
    );
    expect(registry.snapshot()?.frames[0]?.diagnostics[0]?.isProtected).toBe(
      true,
    );
    expect(registry.snapshot()?.frames[0]?.diagnostics[0]?.accessState).toBe(
      "protected",
    );

    // Expiry prunes frame and aborts its signal
    expect(registry.pruneExpired(7000)).toBe(1);
    expect(sig?.aborted).toBe(true);
    expect(registry.snapshot()?.frames).toHaveLength(0);
  });
});
