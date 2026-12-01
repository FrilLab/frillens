import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGpuSession, parseGpuSnapshot } from "../lib/gpu/devtools";
import type { GpuSnapshot } from "../types/gpu";

describe("GPU snapshot validation", () => {
  it("validates capabilities, canvases, timing, and capture counters safely", () => {
    const parsed = parseGpuSnapshot(
      {
        capabilities: {
          canvas2d: true,
          webgl: true,
          webgl2: true,
          webgpu: false,
        },
        canvases: [
          {
            index: 0,
            width: 300,
            height: 150,
            clientWidth: 300,
            clientHeight: 150,
            contextKind: "webgl2",
            contextLost: false,
          },
          {
            index: 1,
            width: -50,
            height: 9999999,
            contextKind: "malicious",
            contextLost: true,
          },
        ],
        capture: {
          active: true,
          observedContexts: ["webgl2", "bogus"],
          drawCalls: 42,
          clears: 5,
          buffersCreated: 3,
          texturesCreated: 2,
          programsOrPipelinesCreated: 1,
          contextLostEvents: 1,
          framesRecorded: 2,
          frames: [
            { frame: 1, deltaMs: 16.666, drawCalls: 20 },
            { frame: 2, deltaMs: 16.712, drawCalls: 22 },
          ],
        },
      },
      {
        fps: 60,
        avgFrameMs: 16.67,
        minFrameMs: 16.2,
        maxFrameMs: 17.1,
        sampleFrames: 30,
      },
    );

    expect(parsed).not.toBeNull();
    expect(parsed?.capabilities.webgpu).toBe(false);
    expect(parsed?.canvases[0]?.contextKind).toBe("webgl2");
    expect(parsed?.canvases[1]?.contextKind).toBe("unobserved");
    expect(parsed?.canvases[1]?.width).toBe(0);
    expect(parsed?.canvases[1]?.height).toBe(65536);
    expect(parsed?.capture?.observedContexts).toEqual(["webgl2"]);
    expect(parsed?.capture?.frames[0]?.deltaMs).toBe(16.67);
    expect(parsed?.timing?.fps).toBe(60);
  });

  it("rejects malformed GPU snapshots", () => {
    expect(parseGpuSnapshot(null)).toBeNull();
    expect(parseGpuSnapshot({ capabilities: {} })).toBeNull();
  });
});

describe("GPU DevTools session", () => {
  const navListeners = new Set<() => void>();
  let evalMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    evalMock = vi.fn((expr: string, cb: (r: unknown, e: unknown) => void) => {
      if (expr.includes('querySelectorAll("canvas")')) {
        cb(
          {
            capabilities: {
              canvas2d: true,
              webgl: true,
              webgl2: true,
              webgpu: false,
            },
            canvases: [
              {
                index: 0,
                width: 256,
                height: 128,
                clientWidth: 256,
                clientHeight: 128,
                contextKind: "unobserved",
                contextLost: false,
              },
            ],
            capture: null,
          },
          undefined,
        );
      } else {
        cb({ ok: true }, undefined);
      }
    });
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
  });

  afterEach(() => {
    navListeners.clear();
    vi.unstubAllGlobals();
  });

  it("scans canvases and clears/uninstalls on navigation", async () => {
    const snapshots: (GpuSnapshot | null)[] = [];
    const session = createGpuSession(
      (s) => {
        snapshots.push(s);
      },
      () => {},
    );
    await session.scan();
    const latest = snapshots.at(-1);
    expect(latest?.canvases).toHaveLength(1);
    expect(latest?.canvases[0]?.contextKind).toBe("unobserved");

    for (const fn of navListeners) fn();
    expect(snapshots.at(-1)).toBeNull();
    expect(
      evalMock.mock.calls.some(
        (call) => typeof call[0] === "string" && call[0].includes("uninstall"),
      ),
    ).toBe(true);
    session.dispose();
  });
});
