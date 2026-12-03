import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGpuSession } from "../lib/gpu/devtools";
import { analyzeShaderMetadata } from "../lib/shaders/analyze";
import {
  createShaderSession,
  type ShaderCandidate,
} from "../lib/shaders/devtools";
import type { GpuSnapshot } from "../types/gpu";

describe("Phase 4: Shader discovery, identity & availability (#41)", () => {
  const reqListeners = new Set<(e: unknown) => void>();
  const navListeners = new Set<() => void>();

  afterEach(() => {
    vi.useRealTimers();
    reqListeners.clear();
    navListeners.clear();
    vi.unstubAllGlobals();
  });

  it("reads unknown-size HAR shaders, refreshes changed URLs, and keeps distinct stages/provenances", async () => {
    const srcV1 = "void main() { gl_Position = vec4(0.0); }";
    const srcV2 = "void main() { gl_Position = vec4(1.0); }";

    vi.stubGlobal("chrome", {
      devtools: {
        inspectedWindow: {
          eval: vi.fn((expr: string, cb: (r: unknown, e: unknown) => void) => {
            if (expr.includes("timeOrigin")) {
              cb({ timeOrigin: 1000 }, undefined);
            } else if (expr.includes("querySelectorAll")) {
              cb(
                [
                  {
                    type: "x-shader/x-vertex",
                    id: "inline-vs",
                    source: srcV1,
                  },
                ],
                undefined,
              );
            } else {
              cb({ ok: true, active: false, entries: [] }, undefined);
            }
          }),
        },
        network: {
          getHAR: vi.fn((cb: (log: { entries: unknown[] }) => void) =>
            cb({
              entries: [
                {
                  request: {
                    method: "GET",
                    url: "https://example.test/s.vert",
                  },
                  response: {
                    status: 200,
                    content: { mimeType: "x-shader/x-vertex" }, // size unknown!
                  },
                  startedDateTime: new Date(1000).toISOString(),
                  getContent: (cb2: (c: string, e: string) => void) =>
                    cb2(srcV1, ""),
                },
              ],
            }),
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

    let candidates: ShaderCandidate[] = [];
    const session = createShaderSession(
      (next) => {
        candidates = next;
      },
      () => {},
      () => {},
    );
    session.start();

    const net = candidates.find((c) => c.sourceKind === "network");
    expect(net?.readable).toBe(true);
    expect(net?.size).toBeNull();
    if (!net) throw new Error("missing network shader");
    const entry1 = await session.read(net);
    expect(entry1.source).toBe(srcV1);

    // Emit updated response at newer timestamp
    for (const fn of reqListeners) {
      fn({
        request: { method: "GET", url: "https://example.test/s.vert" },
        response: {
          status: 200,
          content: { mimeType: "x-shader/x-vertex", size: srcV2.length },
        },
        startedDateTime: new Date(2000).toISOString(),
        getContent: (cb2: (c: string, e: string) => void) => cb2(srcV2, ""),
      });
    }
    const updated = candidates.find((c) => c.id === net.id);
    expect(updated?.revision).toBe(2);
    const entry2 = await session.read(updated ?? net);
    expect(entry2.source).toBe(srcV2);
    session.dispose();
  });

  it("performs final drain when disabling runtime hook so buffered shaders are not lost", async () => {
    vi.useFakeTimers();
    const dom = new JSDOM("<!doctype html><html><body></body></html>", {
      runScripts: "dangerously",
      pretendToBeVisual: true,
    });
    class FakeGL {
      VERTEX_SHADER = 0x8b31;
      FRAGMENT_SHADER = 0x8b30;
      SHADER_TYPE = 0x8b4f;
      COMPILE_STATUS = 0x8b81;
      getShaderParameter(_s: object, p: number) {
        if (p === this.SHADER_TYPE) return this.FRAGMENT_SHADER;
        if (p === this.COMPILE_STATUS) return true;
        return null;
      }
      shaderSource(_s: object, _src: string) {}
      compileShader(_s: object) {}
    }
    (dom.window as unknown as Record<string, unknown>).WebGLRenderingContext =
      FakeGL;

    vi.stubGlobal("chrome", {
      devtools: {
        inspectedWindow: {
          eval: vi.fn((expr: string, cb: (r: unknown, e: unknown) => void) => {
            if (expr.includes("timeOrigin")) {
              cb({ timeOrigin: 1000 }, undefined);
            } else if (expr.includes("querySelectorAll")) {
              cb([], undefined);
            } else {
              try {
                cb(dom.window.eval(expr), undefined);
              } catch (err) {
                cb(undefined, err);
              }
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

    let candidates: ShaderCandidate[] = [];
    const session = createShaderSession(
      (next) => {
        candidates = next;
      },
      () => {},
      () => {},
    );
    session.start();
    expect(await session.setRuntimeHook(true)).toBe(true);

    // Compile shader in page WITHOUT manually polling
    const gl = new FakeGL();
    const sh = {};
    gl.shaderSource(
      sh,
      "precision mediump float; void main(){ gl_FragColor = vec4(1.0); }",
    );
    gl.compileShader(sh);

    // Disable hook -> final drain must capture it before uninstalling!
    expect(await session.setRuntimeHook(false)).toBe(false);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.sourceKind).toBe("runtime-hook");
    expect(candidates[0]?.compileStatus).toBe("compiled");
    session.dispose();
  });
});

describe("Phase 4: GLSL/WGSL lexical & multi-stage analysis (#42)", () => {
  it("ignores comments, parses GLSL ES 3.00 layouts/blocks/arrays/outputs, and reports unbalanced syntax", () => {
    const glsl3 = `#version 300 es
// gl_Position should not trigger vertex stage in a comment!
/* multi-line
   comment with gl_Position */
precision highp float;
struct Light { vec3 pos; };
layout(std140, binding = 0) uniform Scene {
  mat4 view;
} u_scene;
uniform vec2 u_a, u_b;
uniform mat4 u_bones[16];
layout(location = 0) in vec2 v_uv;
layout(location = 0) out vec4 fragColor;
void main() {
  fragColor = vec4(v_uv, 0.0, 1.0);
}`;
    const meta = analyzeShaderMetadata(glsl3, "glsl");
    expect(meta.stage).toBe("fragment");
    expect(meta.stageConfidence).toBe("inferred");
    expect(meta.version).toBe("300 es");
    expect(meta.partial).toBeUndefined();
    expect(meta.uniforms).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "block",
          name: "Scene (u_scene)",
          binding: "layout(std140, binding = 0)",
        }),
        expect.objectContaining({ kind: "struct", name: "Light" }),
        expect.objectContaining({ kind: "uniform", type: "vec2", name: "u_a" }),
        expect.objectContaining({ kind: "uniform", type: "vec2", name: "u_b" }),
        expect.objectContaining({
          kind: "uniform",
          type: "mat4",
          name: "u_bones[16]",
        }),
        expect.objectContaining({
          kind: "output",
          type: "vec4",
          name: "fragColor",
          binding: "layout(location = 0)",
        }),
      ]),
    );

    const broken = analyzeShaderMetadata(
      "void main() { gl_FragColor = vec4(1.0);",
      "glsl",
    );
    expect(broken.partial).toBe(true);
    expect(broken.parseWarnings).toContain("unbalanced_braces");
  });

  it("parses multi-stage WGSL modules, nested comments, and reordered bindings", () => {
    const wgsl = `/* nested /* @compute comment */ still comment */
@binding(2) @group(1) var<storage, read_write> outBuf: array<f32>;
@vertex fn vs_main() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }
@fragment fn fs_main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }`;
    const meta = analyzeShaderMetadata(wgsl, "wgsl");
    expect(meta.stage).toBe("multi");
    expect(meta.stages).toEqual(["vertex", "fragment"]);
    expect(meta.entryPoints).toEqual(["@vertex vs_main", "@fragment fs_main"]);
    expect(meta.uniforms).toEqual([
      {
        kind: "binding",
        resource: "storageBuffer",
        type: "array<f32>",
        name: "outBuf",
        binding: "@group(1) @binding(2) <storage, read_write>",
      },
    ]);
  });
});

describe("Phase 4: GPU capture semantics & auto-termination (#43)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("separates attempted vs succeeded draws, tracks instanced draws, context loss/recovery, and TTL final snapshot", async () => {
    const dom = new JSDOM("<!doctype html><html><body></body></html>", {
      runScripts: "dangerously",
      pretendToBeVisual: true,
    });
    const listeners = new Map<string, Set<EventListener>>();
    const canvasEl = {
      width: 100,
      height: 50,
      getBoundingClientRect: () => ({ width: 100, height: 50 }),
      addEventListener: (t: string, fn: EventListener) => {
        const set = listeners.get(t) ?? new Set();
        set.add(fn);
        listeners.set(t, set);
      },
      removeEventListener: (t: string, fn: EventListener) => {
        listeners.get(t)?.delete(fn);
      },
      dispatchEvent: (ev: { type: string }) => {
        for (const fn of listeners.get(ev.type) ?? []) fn(ev as Event);
      },
    };
    class FakeGL2 {
      drawArrays(_m: number, _f: number, c: number) {
        if (c < 0) throw new Error("invalid count");
      }
      drawArraysInstanced() {}
      clear() {}
      createBuffer() {
        return {};
      }
      createTexture() {
        return {};
      }
      createProgram() {
        return {};
      }
    }
    const gl2 = new FakeGL2();
    class FakeCanvas {
      getContext(_type?: string) {
        return gl2;
      }
    }
    (dom.window as unknown as Record<string, unknown>).HTMLCanvasElement =
      FakeCanvas;
    (dom.window as unknown as Record<string, unknown>).WebGL2RenderingContext =
      FakeGL2;
    (
      dom.window.document as unknown as { querySelectorAll: () => unknown[] }
    ).querySelectorAll = () => [canvasEl];

    vi.stubGlobal("chrome", {
      devtools: {
        inspectedWindow: {
          eval: vi.fn((expr: string, cb: (r: unknown, e: unknown) => void) => {
            try {
              cb(dom.window.eval(expr), undefined);
            } catch (err) {
              cb(undefined, err);
            }
          }),
        },
        network: {
          onNavigated: { addListener: () => {}, removeListener: () => {} },
        },
      },
    });

    let latest: GpuSnapshot | null = null;
    const setLatest = (s: GpuSnapshot | null) => {
      latest = s;
    };
    const session = createGpuSession(setLatest, () => {});
    await session.startCapture();
    const snap1 = latest as GpuSnapshot | null;
    expect(snap1?.capture?.active).toBe(true);

    // Invoke getContext via FakeCanvas prototype
    const fakeCanvas = new FakeCanvas();
    Object.assign(fakeCanvas, canvasEl);
    fakeCanvas.getContext("webgl2");

    // 1 failing draw + 1 successful draw + 1 instanced draw
    expect(() => gl2.drawArrays(4, 0, -1)).toThrow();
    gl2.drawArrays(4, 0, 3);
    gl2.drawArraysInstanced();

    // Context lost then restored
    canvasEl.dispatchEvent({ type: "webglcontextlost" });
    canvasEl.dispatchEvent({ type: "webglcontextrestored" });

    // Advance past 120 frames (~2s at 60fps) -> page uninstalls hook & freezes final snapshot, polling updates UI automatically!
    await vi.advanceTimersByTimeAsync(2500);
    const snap2 = latest as GpuSnapshot | null;
    expect(snap2?.capture?.active).toBe(false);
    expect(snap2?.capture?.endReason).toBe("frame_limit");
    expect(snap2?.capture?.attemptedDrawCalls).toBe(3);
    expect(snap2?.capture?.drawCalls).toBe(2);
    expect(snap2?.capture?.instancedDraws).toBe(1);
    expect(snap2?.capture?.contextLostEvents).toBe(1);
    expect(snap2?.capture?.contextRestoredEvents).toBe(1);
    expect(snap2?.capture?.perContext?.[0]?.contextKind).toBe("webgl2");

    // Clear removes frozen final snapshot too
    session.clear();
    expect(
      (dom.window as unknown as Record<string, unknown>).__frillens_gpu_final__,
    ).toBeUndefined();
    session.dispose();
  });
});
