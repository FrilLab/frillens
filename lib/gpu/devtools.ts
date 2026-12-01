import type {
  GpuCanvasInfo,
  GpuCapabilities,
  GpuCaptureSummary,
  GpuContextKind,
  GpuFrameSample,
  GpuSnapshot,
  GpuTimingSample,
} from "../../types/gpu";
import { MAX_SESSION_MS } from "../assets/resource";
import {
  buildTransactionalInstallExpression,
  buildTransactionalUninstallExpression,
} from "../runtime/instrumentation";
import {
  createAsyncSerializer,
  createOperationScope,
  evalInspectedWindow,
  sleepWithSignal,
} from "../runtime/session";

const MAX_CANVASES = 50;
const MAX_CAPTURE_FRAMES = 120;
const GPU_CAPTURE_KEY = "__frillens_gpu_capture__";
const RAF_TIMING_KEY = "__frillens_raf_timing__";
const GPU_CAPTURE_TTL_MS = 15_000;
const RAF_TIMING_TTL_MS = 3_000;

export const GPU_READONLY_SCAN = `(() => {
  const capabilities = {
    canvas2d: typeof CanvasRenderingContext2D === "function",
    webgl: typeof WebGLRenderingContext === "function",
    webgl2: typeof WebGL2RenderingContext === "function",
    webgpu: typeof navigator !== "undefined" && "gpu" in navigator,
  };
  const cap = window[${JSON.stringify(GPU_CAPTURE_KEY)}];
  const observedMap = cap?.canvasKinds;
  const lostSet = cap?.lostCanvases;
  const canvases = [];
  const list = Array.from(document.querySelectorAll("canvas")).slice(0, 50);
  for (let i = 0; i < list.length; i++) {
    const el = list[i];
    const rect = el.getBoundingClientRect();
    canvases.push({
      index: i,
      width: el.width,
      height: el.height,
      clientWidth: Math.round(rect.width),
      clientHeight: Math.round(rect.height),
      contextKind: observedMap?.get(el) || "unobserved",
      contextLost: Boolean(lostSet?.has(el)),
    });
  }
  return {
    capabilities,
    canvases,
    capture: cap?.summary ? cap.summary() : null,
  };
})()`;

function buildStartRafTimingExpr(token: string): string {
  const keyLit = JSON.stringify(RAF_TIMING_KEY);
  const tokenLit = JSON.stringify(token);
  return `(() => {
  const key = ${keyLit};
  const token = ${tokenLit};
  const existing = window[key];
  if (existing && typeof existing.cancel === "function") {
    existing.cancel();
  }
  const deltas = [];
  let last = performance.now();
  const start = last;
  let disposed = false;
  let ttlTimer = 0;

  const state = {
    token,
    running: true,
    done: false,
    result: null,
    rafId: 0,
    cancel(expectedToken) {
      if (expectedToken && expectedToken !== token) return false;
      if (disposed) return true;
      disposed = true;
      state.running = false;
      if (state.rafId) {
        cancelAnimationFrame(state.rafId);
        state.rafId = 0;
      }
      if (ttlTimer) {
        clearTimeout(ttlTimer);
        ttlTimer = 0;
      }
      window.removeEventListener("pagehide", onPageHide);
      if (window[key] === state) {
        try { delete window[key]; } catch { window[key] = undefined; }
      }
      return true;
    },
  };

  const finish = () => {
    state.running = false;
    state.done = true;
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }
    if (ttlTimer) {
      clearTimeout(ttlTimer);
      ttlTimer = 0;
    }
    window.removeEventListener("pagehide", onPageHide);
    const valid = deltas.filter((d) => Number.isFinite(d) && d > 0);
    if (valid.length > 0) {
      const sum = valid.reduce((a, b) => a + b, 0);
      const avg = sum / valid.length;
      state.result = {
        fps: Math.round((1000 / avg) * 10) / 10,
        avgFrameMs: Math.round(avg * 100) / 100,
        minFrameMs: Math.round(Math.min(...valid) * 100) / 100,
        maxFrameMs: Math.round(Math.max(...valid) * 100) / 100,
        sampleFrames: valid.length,
      };
    }
  };

  const onPageHide = () => {
    state.cancel(token);
  };
  window.addEventListener("pagehide", onPageHide);

  const step = (now) => {
    if (disposed || !state.running || window[key] !== state) return;
    deltas.push(now - last);
    last = now;
    if (deltas.length >= 30 || now - start >= 1200) {
      finish();
      return;
    }
    state.rafId = requestAnimationFrame(step);
  };

  ttlTimer = setTimeout(() => {
    if (!disposed && window[key] === state) {
      finish();
    }
  }, ${RAF_TIMING_TTL_MS});

  window[key] = state;
  state.rafId = requestAnimationFrame(step);
  return { ok: true, token };
})()`;
}

function buildPollRafTimingExpr(token: string): string {
  const keyLit = JSON.stringify(RAF_TIMING_KEY);
  const tokenLit = JSON.stringify(token);
  return `(() => {
  const state = window[${keyLit}];
  if (!state || state.token !== ${tokenLit}) return { done: true, result: null };
  if (!state.done) return { done: false, result: null };
  const res = state.result;
  state.cancel(${tokenLit});
  return { done: true, result: res };
})()`;
}

function buildCancelRafTimingExpr(expectedToken?: string | null): string {
  const keyLit = JSON.stringify(RAF_TIMING_KEY);
  const tokenLit = expectedToken ? JSON.stringify(expectedToken) : "null";
  return `(() => {
  const state = window[${keyLit}];
  if (!state) return { ok: true };
  if (typeof state.cancel === "function") {
    state.cancel(${tokenLit});
  } else if (!${tokenLit}) {
    try { delete window[${keyLit}]; } catch {}
  }
  return { ok: true };
})()`;
}

function buildGpuCaptureInstallExpr(token: string): string {
  return buildTransactionalInstallExpression({
    globalKey: GPU_CAPTURE_KEY,
    token,
    ttlMs: GPU_CAPTURE_TTL_MS,
    setupBody: `
      const canvasKinds = new WeakMap();
      const lostCanvases = new WeakSet();
      const trackedContextCanvases = new WeakSet();
      const observedKinds = new Set();
      const frames = [];
      let drawCalls = 0;
      let clears = 0;
      let buffersCreated = 0;
      let texturesCreated = 0;
      let programsOrPipelinesCreated = 0;
      let contextLostEvents = 0;
      let frameDraws = 0;
      let rafId = 0;
      let lastFrame = performance.now();

      addCleanup(() => {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      });

      if (typeof HTMLCanvasElement === "function" && HTMLCanvasElement.prototype) {
        wrapMethod(HTMLCanvasElement.prototype, "getContext", {
          after(canvas, args, ctx) {
            const type = args[0];
            if (!ctx || typeof type !== "string") return;
            const norm =
              type === "2d" || type === "webgl" || type === "webgl2" || type === "webgpu"
                ? type
                : type === "experimental-webgl"
                  ? "webgl"
                  : null;
            if (!norm) return;
            canvasKinds.set(canvas, norm);
            observedKinds.add(norm);
            if (!trackedContextCanvases.has(canvas)) {
              trackedContextCanvases.add(canvas);
              addListener(canvas, "webglcontextlost", () => {
                if (!state.isActive()) return;
                lostCanvases.add(canvas);
                contextLostEvents += 1;
              });
              addListener(canvas, "webglcontextrestored", () => {
                if (!state.isActive()) return;
                lostCanvases.delete(canvas);
              });
            }
          },
        });
      }

      const hookProto = (Ctor, method, fn) => {
        if (typeof Ctor !== "function" || !Ctor.prototype) return;
        wrapMethod(Ctor.prototype, method, {
          after() {
            fn();
          },
        });
      };

      for (const Ctor of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
        for (const m of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"]) {
          hookProto(Ctor, m, () => { drawCalls += 1; frameDraws += 1; });
        }
        hookProto(Ctor, "clear", () => { clears += 1; });
        hookProto(Ctor, "createBuffer", () => { buffersCreated += 1; });
        hookProto(Ctor, "createTexture", () => { texturesCreated += 1; });
        hookProto(Ctor, "createProgram", () => { programsOrPipelinesCreated += 1; });
      }

      hookProto(window.CanvasRenderingContext2D, "drawImage", () => { drawCalls += 1; frameDraws += 1; });
      hookProto(window.CanvasRenderingContext2D, "fillRect", () => { drawCalls += 1; frameDraws += 1; });

      hookProto(window.GPUDevice, "createBuffer", () => { buffersCreated += 1; });
      hookProto(window.GPUDevice, "createTexture", () => { texturesCreated += 1; });
      hookProto(window.GPUDevice, "createRenderPipeline", () => { programsOrPipelinesCreated += 1; });
      hookProto(window.GPURenderPassEncoder, "draw", () => { drawCalls += 1; frameDraws += 1; });
      hookProto(window.GPURenderPassEncoder, "drawIndexed", () => { drawCalls += 1; frameDraws += 1; });

      state.canvasKinds = canvasKinds;
      state.lostCanvases = lostCanvases;
      state.summary = () => ({
        active: state.active,
        observedContexts: Array.from(observedKinds),
        drawCalls,
        clears,
        buffersCreated,
        texturesCreated,
        programsOrPipelinesCreated,
        contextLostEvents,
        framesRecorded: frames.length,
        frames: frames.slice(-120),
      });

      const tick = (now) => {
        if (!state.isActive()) return;
        if (frames.length < 120) {
          frames.push({
            frame: frames.length + 1,
            deltaMs: Math.round((now - lastFrame) * 100) / 100,
            drawCalls: frameDraws,
          });
          frameDraws = 0;
          lastFrame = now;
          rafId = requestAnimationFrame(tick);
        } else {
          state.uninstall(token);
        }
      };
      rafId = requestAnimationFrame(tick);
    `,
  });
}

function record(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function int(v: unknown, max = 1_000_000_000): number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0
    ? Math.min(max, v)
    : 0;
}

function float(v: unknown, max = 1_000_000): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0
    ? Math.round(Math.min(max, v) * 100) / 100
    : 0;
}

function contextKind(v: unknown): GpuContextKind {
  return v === "2d" || v === "webgl" || v === "webgl2" || v === "webgpu"
    ? v
    : "unobserved";
}

function createToken(): string {
  return typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `tok-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function parseGpuSnapshot(
  raw: unknown,
  timing: GpuTimingSample | null = null,
): GpuSnapshot | null {
  const input = record(raw);
  const rawCaps = record(input.capabilities);
  if (typeof rawCaps.canvas2d !== "boolean") return null;

  const capabilities: GpuCapabilities = {
    canvas2d: rawCaps.canvas2d === true,
    webgl: rawCaps.webgl === true,
    webgl2: rawCaps.webgl2 === true,
    webgpu: rawCaps.webgpu === true,
  };

  const canvases: GpuCanvasInfo[] = Array.isArray(input.canvases)
    ? input.canvases.slice(0, MAX_CANVASES).map((c, index) => {
        const item = record(c);
        return {
          index: int(item.index, MAX_CANVASES) || index,
          width: int(item.width, 65536),
          height: int(item.height, 65536),
          clientWidth: int(item.clientWidth, 65536),
          clientHeight: int(item.clientHeight, 65536),
          contextKind: contextKind(item.contextKind),
          contextLost: item.contextLost === true,
        };
      })
    : [];

  let capture: GpuCaptureSummary | null = null;
  if (input.capture && typeof input.capture === "object") {
    const cap = record(input.capture);
    const observedContexts = Array.isArray(cap.observedContexts)
      ? cap.observedContexts
          .slice(0, 8)
          .map(contextKind)
          .filter((k) => k !== "unobserved")
      : [];
    const frames: GpuFrameSample[] = Array.isArray(cap.frames)
      ? cap.frames.slice(0, MAX_CAPTURE_FRAMES).map((f, idx) => {
          const item = record(f);
          return {
            frame: int(item.frame, MAX_CAPTURE_FRAMES) || idx + 1,
            deltaMs: float(item.deltaMs, 60000),
            drawCalls: int(item.drawCalls, 1_000_000),
          };
        })
      : [];
    capture = {
      active: cap.active === true,
      observedContexts: [...new Set(observedContexts)],
      drawCalls: int(cap.drawCalls),
      clears: int(cap.clears),
      buffersCreated: int(cap.buffersCreated),
      texturesCreated: int(cap.texturesCreated),
      programsOrPipelinesCreated: int(cap.programsOrPipelinesCreated),
      contextLostEvents: int(cap.contextLostEvents),
      framesRecorded: int(cap.framesRecorded, MAX_CAPTURE_FRAMES),
      frames,
    };
  }

  return { capabilities, canvases, timing, capture };
}

export interface GpuSession {
  scan: () => Promise<void>;
  measureTiming: () => Promise<void>;
  startCapture: () => Promise<void>;
  stopCapture: () => Promise<void>;
  clear: () => void;
  dispose: () => void;
}

export function createGpuSession(
  onSnapshot: (snapshot: GpuSnapshot | null) => void,
  onBusy: (busy: boolean) => void,
): GpuSession {
  const scope = createOperationScope();
  const serialize = createAsyncSerializer();
  const sessionToken = createToken();
  let lastTiming: GpuTimingSample | null = null;
  let activeCaptureToken: string | null = null;
  let activeRafToken: string | null = null;

  function scheduleClear() {
    scope.setTimeout(clear, MAX_SESSION_MS);
  }

  function clear() {
    scope.invalidate();
    lastTiming = null;
    const captureToken = activeCaptureToken ?? sessionToken;
    const rafToken = activeRafToken ?? sessionToken;
    activeCaptureToken = null;
    activeRafToken = null;
    void evalInspectedWindow(
      buildTransactionalUninstallExpression(GPU_CAPTURE_KEY, captureToken),
      { timeoutMs: 3000 },
    ).catch(() => {});
    void evalInspectedWindow(buildCancelRafTimingExpr(rafToken), {
      timeoutMs: 3000,
    }).catch(() => {});
    onBusy(false);
    onSnapshot(null);
  }

  chrome.devtools.network.onNavigated.addListener(clear);

  function scan(): Promise<void> {
    const op = scope.begin();
    return serialize(async () => {
      if (!op.isCurrent()) return;
      onBusy(true);
      try {
        const raw = await evalInspectedWindow(GPU_READONLY_SCAN, {
          timeoutMs: 5000,
          signal: op.signal,
        });
        if (!op.isCurrent()) return;
        const parsed = parseGpuSnapshot(raw, lastTiming);
        onSnapshot(parsed);
        scheduleClear();
      } catch {
        if (op.isCurrent()) onSnapshot(null);
      } finally {
        if (op.isCurrent()) onBusy(false);
      }
    });
  }

  function measureTiming(): Promise<void> {
    const op = scope.begin();
    return serialize(async () => {
      if (!op.isCurrent()) return;
      const rafToken = createToken();
      activeRafToken = rafToken;
      onBusy(true);
      try {
        await evalInspectedWindow(buildStartRafTimingExpr(rafToken), {
          timeoutMs: 5000,
          signal: op.signal,
        });
        for (let i = 0; i < 20 && op.isCurrent(); i++) {
          const slept = await sleepWithSignal(150, op.signal);
          if (!slept || !op.isCurrent()) return;
          const polled = record(
            await evalInspectedWindow(buildPollRafTimingExpr(rafToken), {
              timeoutMs: 5000,
              signal: op.signal,
            }),
          );
          if (polled.done) {
            const r = record(polled.result);
            if (typeof r.fps === "number" && Number.isFinite(r.fps)) {
              lastTiming = {
                fps: float(r.fps, 1000),
                avgFrameMs: float(r.avgFrameMs, 60000),
                minFrameMs: float(r.minFrameMs, 60000),
                maxFrameMs: float(r.maxFrameMs, 60000),
                sampleFrames: int(r.sampleFrames, 120),
              };
            }
            break;
          }
        }
        if (!op.isCurrent()) return;
        const raw = await evalInspectedWindow(GPU_READONLY_SCAN, {
          timeoutMs: 5000,
          signal: op.signal,
        });
        if (op.isCurrent()) {
          onSnapshot(parseGpuSnapshot(raw, lastTiming));
          scheduleClear();
        }
      } catch {
      } finally {
        if (activeRafToken === rafToken) {
          activeRafToken = null;
        }
        void evalInspectedWindow(buildCancelRafTimingExpr(rafToken), {
          timeoutMs: 3000,
        }).catch(() => {});
        if (op.isCurrent()) onBusy(false);
      }
    });
  }

  function startCapture(): Promise<void> {
    const op = scope.begin();
    return serialize(async () => {
      if (!op.isCurrent()) return;
      const token = createToken();
      onBusy(true);
      try {
        // Wait for the page-side eval callback (bounded by timeoutMs) so a delayed
        // install that finishes after clear/navigation is still rolled back by token.
        const res = record(
          await evalInspectedWindow(buildGpuCaptureInstallExpr(token), {
            timeoutMs: 5000,
          }),
        );
        if (!op.isCurrent()) {
          if (res.ok === true) {
            void evalInspectedWindow(
              buildTransactionalUninstallExpression(GPU_CAPTURE_KEY, token),
              { timeoutMs: 3000 },
            ).catch(() => {});
          }
          return;
        }
        if (res.ok === true) {
          activeCaptureToken = token;
        }
        const raw = await evalInspectedWindow(GPU_READONLY_SCAN, {
          timeoutMs: 5000,
          signal: op.signal,
        });
        if (op.isCurrent()) {
          onSnapshot(parseGpuSnapshot(raw, lastTiming));
          scheduleClear();
        }
      } catch {
        if (!op.isCurrent()) {
          void evalInspectedWindow(
            buildTransactionalUninstallExpression(GPU_CAPTURE_KEY, token),
            { timeoutMs: 3000 },
          ).catch(() => {});
        }
      } finally {
        if (op.isCurrent()) onBusy(false);
      }
    });
  }

  function stopCapture(): Promise<void> {
    const op = scope.begin();
    return serialize(async () => {
      if (!op.isCurrent()) return;
      const token = activeCaptureToken;
      onBusy(true);
      try {
        const raw = await evalInspectedWindow(GPU_READONLY_SCAN, {
          timeoutMs: 5000,
          signal: op.signal,
        });
        if (token) {
          await evalInspectedWindow(
            buildTransactionalUninstallExpression(GPU_CAPTURE_KEY, token),
            { timeoutMs: 3000 },
          ).catch(() => {});
          if (activeCaptureToken === token) activeCaptureToken = null;
        }
        if (!op.isCurrent()) return;
        const parsed = parseGpuSnapshot(raw, lastTiming);
        if (parsed?.capture) parsed.capture.active = false;
        onSnapshot(parsed);
      } catch {
      } finally {
        if (op.isCurrent()) onBusy(false);
      }
    });
  }

  function dispose() {
    chrome.devtools.network.onNavigated.removeListener(clear);
    clear();
    scope.dispose();
  }

  return { scan, measureTiming, startCapture, stopCapture, clear, dispose };
}
