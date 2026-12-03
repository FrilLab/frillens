import type {
  GpuCanvasInfo,
  GpuCapabilities,
  GpuCaptureEndReason,
  GpuCaptureSummary,
  GpuContextKind,
  GpuContextStats,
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
const GPU_FINAL_KEY = "__frillens_gpu_final__";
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
  const fin = window[${JSON.stringify(GPU_FINAL_KEY)}];
  const observedMap = cap?.canvasKinds || fin?.canvasKinds;
  const lostSet = cap?.lostCanvases || fin?.lostCanvases;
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
  const capture = cap?.summary
    ? cap.summary()
    : (fin?.summary ? fin.summary() : null);
  return {
    capabilities,
    canvases,
    capture,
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

function buildClearFinalExpr(): string {
  const finalKeyLit = JSON.stringify(GPU_FINAL_KEY);
  return `(() => { try { delete window[${finalKeyLit}]; } catch { window[${finalKeyLit}] = undefined; } return { ok: true }; })()`;
}

function buildGpuCaptureInstallExpr(token: string): string {
  const finalKeyLit = JSON.stringify(GPU_FINAL_KEY);
  return buildTransactionalInstallExpression({
    globalKey: GPU_CAPTURE_KEY,
    token,
    ttlMs: GPU_CAPTURE_TTL_MS,
    setupBody: `
      try { delete window[${finalKeyLit}]; } catch { window[${finalKeyLit}] = undefined; }
      const canvasKinds = new WeakMap();
      const lostCanvases = new WeakSet();
      const trackedContextCanvases = new WeakSet();
      const observedKinds = new Set();
      const perContextMap = new Map();
      const frames = [];
      const startedAt = performance.now();
      const resources = {
        bufferDataCalls: 0, bufferUpdateCalls: 0, bufferSizeArguments: 0,
        textureUploadCalls: 0, mipmapCalls: 0, bufferDisposals: 0,
        textureDisposals: 0, framebuffersCreated: 0,
      };
      let drawCalls = 0;
      let attemptedDrawCalls = 0;
      let instancedDraws = 0;
      let indirectDraws = 0;
      let computeDispatches = 0;
      let clears = 0;
      let buffersCreated = 0;
      let texturesCreated = 0;
      let programsOrPipelinesCreated = 0;
      let contextLostEvents = 0;
      let contextRestoredEvents = 0;
      let frameDraws = 0;
      let rafId = 0;
      let installSucceeded = false;
      let endReason = "active";
      let lastFrame = startedAt;

      const inferKind = (ctx) => {
        if (!ctx || typeof ctx !== "object") return null;
        if (typeof WebGL2RenderingContext === "function" && ctx instanceof WebGL2RenderingContext) return "webgl2";
        if (typeof WebGLRenderingContext === "function" && ctx instanceof WebGLRenderingContext) return "webgl";
        if (typeof CanvasRenderingContext2D === "function" && ctx instanceof CanvasRenderingContext2D) return "2d";
        if (typeof GPUDevice === "function" && ctx instanceof GPUDevice) return "webgpu";
        return null;
      };

      const ctxBucket = (ctx, fallbackKind) => {
        const kind = inferKind(ctx) || fallbackKind;
        if (!kind || perContextMap.size >= 16 && !perContextMap.has(ctx)) return null;
        observedKinds.add(kind);
        let bucket = perContextMap.get(ctx);
        if (!bucket) {
          bucket = { contextKind: kind, drawCalls: 0, clears: 0, buffersCreated: 0, texturesCreated: 0 };
          perContextMap.set(ctx, bucket);
        }
        return bucket;
      };

      const buildSummary = () => ({
        captureId: token,
        active: state.active,
        endReason: state.active ? "active" : endReason,
        elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
        observedContexts: Array.from(observedKinds),
        drawCalls,
        attemptedDrawCalls,
        instancedDraws,
        indirectDraws,
        computeDispatches,
        clears,
        buffersCreated,
        texturesCreated,
        programsOrPipelinesCreated,
        contextLostEvents,
        contextRestoredEvents,
        framesRecorded: frames.length,
        resources: { ...resources },
        frames: frames.slice(-120),
        perContext: Array.from(perContextMap.values()),
      });

      addCleanup(() => {
        if (rafId && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
        if (!installSucceeded) return;
        if (endReason === "active") endReason = "ttl_expired";
        const frozen = buildSummary();
        frozen.active = false;
        window[${finalKeyLit}] = {
          token,
          canvasKinds,
          lostCanvases,
          summary: () => frozen,
        };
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
            ctxBucket(ctx, norm);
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
                contextRestoredEvents += 1;
              });
            }
          },
        });
      }

      const hookDraw = (Ctor, method, opts = {}) => {
        if (typeof Ctor !== "function" || !Ctor.prototype) return;
        wrapMethod(Ctor.prototype, method, {
          before() {
            attemptedDrawCalls += 1;
          },
          after(ctx) {
            drawCalls += 1;
            frameDraws += 1;
            if (opts.instanced) instancedDraws += 1;
            if (opts.indirect) indirectDraws += 1;
            if (opts.compute) computeDispatches += 1;
            const b = ctxBucket(ctx, opts.fallbackKind || null);
            if (b) b.drawCalls += 1;
          },
        });
      };

      const hookResource = (Ctor, method, field, fallbackKind) => {
        if (typeof Ctor !== "function" || !Ctor.prototype) return;
        wrapMethod(Ctor.prototype, method, {
          after(ctx, _args, res) {
            if (field === "clears") clears += 1;
            else if (field === "buffersCreated") buffersCreated += 1;
            else if (field === "texturesCreated") texturesCreated += 1;
            else if (field === "programsOrPipelinesCreated") {
              if (res && typeof res.then === "function") {
                res.then(() => {
                  if (state.isActive()) programsOrPipelinesCreated += 1;
                }).catch(() => {});
                return;
              }
              programsOrPipelinesCreated += 1;
            }
            const b = ctxBucket(ctx, fallbackKind);
            if (b && field in b) b[field] += 1;
          },
        });
      };

      const hookResourceCall = (Ctor, method, field, sizeArgument = false) => {
        if (typeof Ctor !== "function" || !Ctor.prototype) return;
        wrapMethod(Ctor.prototype, method, {
          after(_ctx, args) {
            resources[field] = Math.min(resources[field] + 1, 1_000_000);
            if (sizeArgument && Number.isSafeInteger(args[1]) && args[1] >= 0)
              resources.bufferSizeArguments = Math.min(resources.bufferSizeArguments + args[1], 2 ** 40);
          },
        });
      };

      for (const Ctor of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
        hookDraw(Ctor, "drawArrays");
        hookDraw(Ctor, "drawElements");
        hookDraw(Ctor, "drawRangeElements");
        hookDraw(Ctor, "drawArraysInstanced", { instanced: true });
        hookDraw(Ctor, "drawElementsInstanced", { instanced: true });
        hookResource(Ctor, "clear", "clears");
        hookResource(Ctor, "createBuffer", "buffersCreated");
        hookResource(Ctor, "createTexture", "texturesCreated");
        hookResource(Ctor, "createProgram", "programsOrPipelinesCreated");
        hookResourceCall(Ctor, "bufferData", "bufferDataCalls", true);
        hookResourceCall(Ctor, "bufferSubData", "bufferUpdateCalls");
        for (const method of ["texImage2D", "texSubImage2D", "texImage3D", "texSubImage3D", "compressedTexImage2D", "compressedTexSubImage2D", "compressedTexImage3D", "compressedTexSubImage3D"])
          hookResourceCall(Ctor, method, "textureUploadCalls");
        hookResourceCall(Ctor, "generateMipmap", "mipmapCalls");
        hookResourceCall(Ctor, "deleteBuffer", "bufferDisposals");
        hookResourceCall(Ctor, "deleteTexture", "textureDisposals");
        hookResourceCall(Ctor, "createFramebuffer", "framebuffersCreated");
      }

      hookDraw(window.CanvasRenderingContext2D, "drawImage", { fallbackKind: "2d" });
      hookDraw(window.CanvasRenderingContext2D, "fillRect", { fallbackKind: "2d" });

      hookResourceCall(window.GPUBuffer, "destroy", "bufferDisposals");
      hookResourceCall(window.GPUTexture, "destroy", "textureDisposals");
      hookResourceCall(window.GPUQueue, "writeBuffer", "bufferUpdateCalls");
      hookResourceCall(window.GPUQueue, "writeTexture", "textureUploadCalls");
      hookResource(window.GPUDevice, "createBuffer", "buffersCreated", "webgpu");
      hookResource(window.GPUDevice, "createTexture", "texturesCreated", "webgpu");
      hookResource(window.GPUDevice, "createRenderPipeline", "programsOrPipelinesCreated", "webgpu");
      hookResource(window.GPUDevice, "createComputePipeline", "programsOrPipelinesCreated", "webgpu");
      hookResource(window.GPUDevice, "createRenderPipelineAsync", "programsOrPipelinesCreated", "webgpu");
      hookResource(window.GPUDevice, "createComputePipelineAsync", "programsOrPipelinesCreated", "webgpu");
      hookDraw(window.GPURenderPassEncoder, "draw", { fallbackKind: "webgpu" });
      hookDraw(window.GPURenderPassEncoder, "drawIndexed", { fallbackKind: "webgpu" });
      hookDraw(window.GPURenderPassEncoder, "drawIndirect", { indirect: true, fallbackKind: "webgpu" });
      hookDraw(window.GPURenderPassEncoder, "drawIndexedIndirect", { indirect: true, fallbackKind: "webgpu" });
      hookDraw(window.GPUComputePassEncoder, "dispatchWorkgroups", { compute: true, fallbackKind: "webgpu" });
      hookDraw(window.GPUComputePassEncoder, "dispatchWorkgroupsIndirect", { indirect: true, compute: true, fallbackKind: "webgpu" });

      state.canvasKinds = canvasKinds;
      state.lostCanvases = lostCanvases;
      state.setEndReason = (r) => { endReason = r; };
      state.summary = buildSummary;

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
          if (typeof requestAnimationFrame === "function") {
            rafId = requestAnimationFrame(tick);
          }
        } else {
          endReason = "frame_limit";
          state.uninstall(token);
        }
      };
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(tick);
      }
      installSucceeded = true;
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

function endReasonKind(v: unknown): GpuCaptureEndReason | undefined {
  return v === "active" ||
    v === "manual_stop" ||
    v === "ttl_expired" ||
    v === "frame_limit" ||
    v === "navigation" ||
    v === "unavailable"
    ? v
    : undefined;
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
    const perContext: GpuContextStats[] | undefined = Array.isArray(
      cap.perContext,
    )
      ? cap.perContext
          .slice(0, 16)
          .map((item) => {
            const c = record(item);
            const k = contextKind(c.contextKind);
            if (k === "unobserved") return null;
            return {
              contextKind: k,
              drawCalls: int(c.drawCalls),
              clears: int(c.clears),
              buffersCreated: int(c.buffersCreated),
              texturesCreated: int(c.texturesCreated),
            };
          })
          .filter((x): x is GpuContextStats => x !== null)
      : undefined;
    const reason = endReasonKind(cap.endReason);
    const resources = record(cap.resources);
    capture = {
      ...(typeof cap.captureId === "string"
        ? { captureId: cap.captureId.slice(0, 80) }
        : {}),
      active: cap.active === true,
      ...(reason ? { endReason: reason } : {}),
      ...(typeof cap.elapsedMs === "number"
        ? { elapsedMs: float(cap.elapsedMs, 3_600_000) }
        : {}),
      observedContexts: [...new Set(observedContexts)],
      drawCalls: int(cap.drawCalls),
      ...(typeof cap.attemptedDrawCalls === "number"
        ? { attemptedDrawCalls: int(cap.attemptedDrawCalls) }
        : {}),
      ...(typeof cap.instancedDraws === "number"
        ? { instancedDraws: int(cap.instancedDraws) }
        : {}),
      ...(typeof cap.indirectDraws === "number"
        ? { indirectDraws: int(cap.indirectDraws) }
        : {}),
      ...(typeof cap.computeDispatches === "number"
        ? { computeDispatches: int(cap.computeDispatches) }
        : {}),
      clears: int(cap.clears),
      buffersCreated: int(cap.buffersCreated),
      texturesCreated: int(cap.texturesCreated),
      programsOrPipelinesCreated: int(cap.programsOrPipelinesCreated),
      contextLostEvents: int(cap.contextLostEvents),
      ...(typeof cap.contextRestoredEvents === "number"
        ? { contextRestoredEvents: int(cap.contextRestoredEvents) }
        : {}),
      ...(cap.resources && typeof cap.resources === "object"
        ? {
            resources: {
              bufferDataCalls: int(resources.bufferDataCalls, 1_000_000),
              bufferUpdateCalls: int(resources.bufferUpdateCalls, 1_000_000),
              bufferSizeArguments: int(resources.bufferSizeArguments, 2 ** 40),
              textureUploadCalls: int(resources.textureUploadCalls, 1_000_000),
              mipmapCalls: int(resources.mipmapCalls, 1_000_000),
              bufferDisposals: int(resources.bufferDisposals, 1_000_000),
              textureDisposals: int(resources.textureDisposals, 1_000_000),
              framebuffersCreated: int(
                resources.framebuffersCreated,
                1_000_000,
              ),
            },
          }
        : {}),
      framesRecorded: int(cap.framesRecorded, MAX_CAPTURE_FRAMES),
      frames,
      ...(perContext ? { perContext } : {}),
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
  let pollTimer: ReturnType<typeof setTimeout> | null = null;

  function stopPoll() {
    if (pollTimer !== null) {
      scope.clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function startPoll(token: string) {
    stopPoll();
    const poll = () => {
      pollTimer = null;
      if (activeCaptureToken !== token) return;
      void evalInspectedWindow(GPU_READONLY_SCAN, { timeoutMs: 3000 })
        .then((raw) => {
          if (activeCaptureToken !== token) return;
          const parsed = parseGpuSnapshot(raw, lastTiming);
          if (!parsed) return;
          onSnapshot(parsed);
          if (parsed.capture?.active === true) {
            pollTimer = scope.setTimeout(poll, 400);
          } else {
            activeCaptureToken = null;
          }
        })
        .catch(() => {
          if (activeCaptureToken === token) {
            pollTimer = scope.setTimeout(poll, 600);
          }
        });
    };
    pollTimer = scope.setTimeout(poll, 400);
  }

  function scheduleClear() {
    scope.setTimeout(clear, MAX_SESSION_MS);
  }

  function clear() {
    stopPoll();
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
    void evalInspectedWindow(buildClearFinalExpr(), { timeoutMs: 3000 }).catch(
      () => {},
    );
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
          startPoll(token);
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
      stopPoll();
      const token = activeCaptureToken;
      onBusy(true);
      try {
        if (token) {
          await evalInspectedWindow(
            `(() => { const h = window[${JSON.stringify(GPU_CAPTURE_KEY)}]; if (h?.token === ${JSON.stringify(token)} && h.setEndReason) h.setEndReason("manual_stop"); return true; })()`,
            { timeoutMs: 3000 },
          ).catch(() => {});
        }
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
        if (parsed?.capture) {
          parsed.capture.active = false;
          if (
            !parsed.capture.endReason ||
            parsed.capture.endReason === "active"
          ) {
            parsed.capture.endReason = "manual_stop";
          }
        }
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
