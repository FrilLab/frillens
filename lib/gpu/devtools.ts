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

const MAX_CANVASES = 50;
const MAX_CAPTURE_FRAMES = 120;

export const GPU_READONLY_SCAN = `(() => {
  const capabilities = {
    canvas2d: typeof CanvasRenderingContext2D === "function",
    webgl: typeof WebGLRenderingContext === "function",
    webgl2: typeof WebGL2RenderingContext === "function",
    webgpu: typeof navigator !== "undefined" && "gpu" in navigator,
  };
  const cap = window["__frillens_gpu_capture__"];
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

const START_RAF_TIMING = `(() => {
  const key = "__frillens_raf_timing__";
  if (window[key]?.running) return { ok: true };
  const state = { running: true, done: false, result: null, rafId: 0 };
  window[key] = state;
  const deltas = [];
  let last = performance.now();
  const start = last;
  const step = (now) => {
    if (!state.running) return;
    deltas.push(now - last);
    last = now;
    if (deltas.length >= 30 || now - start >= 1200) {
      state.running = false;
      state.done = true;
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
      return;
    }
    state.rafId = requestAnimationFrame(step);
  };
  state.rafId = requestAnimationFrame(step);
  return { ok: true };
})()`;

const POLL_RAF_TIMING = `(() => {
  const state = window["__frillens_raf_timing__"];
  if (!state) return { done: true, result: null };
  if (!state.done) return { done: false, result: null };
  const res = state.result;
  delete window["__frillens_raf_timing__"];
  return { done: true, result: res };
})()`;

const INSTALL_GPU_CAPTURE = `(() => {
  const key = "__frillens_gpu_capture__";
  if (window[key]?.active) return { ok: true };
  const restores = [];
  const canvasKinds = new WeakMap();
  const lostCanvases = new WeakSet();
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

  const origGetContext = HTMLCanvasElement.prototype.getContext;
  if (typeof origGetContext === "function") {
    const desc = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "getContext");
    if (desc?.configurable) {
      HTMLCanvasElement.prototype.getContext = function(type) {
        const ctx = origGetContext.apply(this, arguments);
        try {
          if (ctx && typeof type === "string") {
            const norm = type === "2d" || type === "webgl" || type === "webgl2" || type === "webgpu"
              ? type : (type === "experimental-webgl" ? "webgl" : null);
            if (norm) {
              canvasKinds.set(this, norm);
              observedKinds.add(norm);
              this.addEventListener("webglcontextlost", () => {
                lostCanvases.add(this);
                contextLostEvents += 1;
              }, { once: true });
            }
          }
        } catch {}
        return ctx;
      };
      restores.push(() => { HTMLCanvasElement.prototype.getContext = origGetContext; });
    }
  }

  const hookProto = (Ctor, method, fn) => {
    if (typeof Ctor !== "function" || !Ctor.prototype) return;
    const desc = Object.getOwnPropertyDescriptor(Ctor.prototype, method);
    if (!desc?.configurable || typeof desc.value !== "function") return;
    const orig = desc.value;
    Ctor.prototype[method] = function() {
      try { fn(); } catch {}
      return orig.apply(this, arguments);
    };
    restores.push(() => { Ctor.prototype[method] = orig; });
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

  const state = {
    active: true,
    canvasKinds,
    lostCanvases,
    summary() {
      return {
        active: this.active,
        observedContexts: Array.from(observedKinds),
        drawCalls,
        clears,
        buffersCreated,
        texturesCreated,
        programsOrPipelinesCreated,
        contextLostEvents,
        framesRecorded: frames.length,
        frames: frames.slice(-120),
      };
    },
    uninstall() {
      this.active = false;
      cancelAnimationFrame(rafId);
      clearTimeout(ttl);
      for (const fn of restores) { try { fn(); } catch {} }
    },
  };

  const tick = (now) => {
    if (!state.active) return;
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
      state.uninstall();
    }
  };
  rafId = requestAnimationFrame(tick);
  const ttl = setTimeout(() => state.uninstall(), 15000);
  window[key] = state;
  return { ok: true };
})()`;

const UNINSTALL_GPU_CAPTURE = `(() => {
  window["__frillens_gpu_capture__"]?.uninstall?.();
  delete window["__frillens_gpu_capture__"];
  delete window["__frillens_raf_timing__"];
  return { ok: true };
})()`;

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

function evalExpr(expression: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), 5000);
    chrome.devtools.inspectedWindow.eval(
      expression,
      (result: unknown, exception: unknown) => {
        clearTimeout(timer);
        if (exception) reject(new Error("eval failed"));
        else resolve(result);
      },
    );
  });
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
  let generation = 0;
  let lastTiming: GpuTimingSample | null = null;
  let sessionTimer: ReturnType<typeof setTimeout> | undefined;

  function scheduleClear() {
    if (sessionTimer !== undefined) clearTimeout(sessionTimer);
    sessionTimer = setTimeout(clear, MAX_SESSION_MS);
  }

  function clear() {
    generation += 1;
    lastTiming = null;
    if (sessionTimer !== undefined) clearTimeout(sessionTimer);
    sessionTimer = undefined;
    void evalExpr(UNINSTALL_GPU_CAPTURE).catch(() => {});
    onBusy(false);
    onSnapshot(null);
  }

  chrome.devtools.network.onNavigated.addListener(clear);

  async function scan() {
    const rev = generation;
    onBusy(true);
    try {
      const raw = await evalExpr(GPU_READONLY_SCAN);
      if (rev !== generation) return;
      const parsed = parseGpuSnapshot(raw, lastTiming);
      onSnapshot(parsed);
      scheduleClear();
    } catch {
      if (rev === generation) onSnapshot(null);
    } finally {
      if (rev === generation) onBusy(false);
    }
  }

  async function measureTiming() {
    const rev = generation;
    onBusy(true);
    try {
      await evalExpr(START_RAF_TIMING);
      for (let i = 0; i < 20 && rev === generation; i++) {
        await new Promise((r) => setTimeout(r, 150));
        if (rev !== generation) return;
        const polled = record(await evalExpr(POLL_RAF_TIMING));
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
      if (rev !== generation) return;
      const raw = await evalExpr(GPU_READONLY_SCAN);
      if (rev === generation) {
        onSnapshot(parseGpuSnapshot(raw, lastTiming));
        scheduleClear();
      }
    } catch {
    } finally {
      if (rev === generation) onBusy(false);
    }
  }

  async function startCapture() {
    const rev = generation;
    onBusy(true);
    try {
      await evalExpr(INSTALL_GPU_CAPTURE);
      if (rev !== generation) return;
      const raw = await evalExpr(GPU_READONLY_SCAN);
      if (rev === generation) {
        onSnapshot(parseGpuSnapshot(raw, lastTiming));
        scheduleClear();
      }
    } catch {
    } finally {
      if (rev === generation) onBusy(false);
    }
  }

  async function stopCapture() {
    const rev = generation;
    onBusy(true);
    try {
      const raw = await evalExpr(GPU_READONLY_SCAN);
      await evalExpr(UNINSTALL_GPU_CAPTURE);
      if (rev !== generation) return;
      const parsed = parseGpuSnapshot(raw, lastTiming);
      if (parsed?.capture) parsed.capture.active = false;
      onSnapshot(parsed);
    } catch {
    } finally {
      if (rev === generation) onBusy(false);
    }
  }

  function dispose() {
    chrome.devtools.network.onNavigated.removeListener(clear);
    clear();
  }

  return { scan, measureTiming, startCapture, stopCapture, clear, dispose };
}
