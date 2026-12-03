import type {
  ShaderCompileStatus,
  ShaderEntry,
  ShaderLanguage,
  ShaderStage,
} from "../../types/shader";
import { MAX_SESSION_MS } from "../assets/resource";
import {
  SessionResourceBudget,
  sanitizeUrlForDiagnostics,
} from "../runtime/budget";
import {
  buildTransactionalInstallExpression,
  buildTransactionalUninstallExpression,
} from "../runtime/instrumentation";
import {
  createAsyncSerializer,
  createOperationScope,
  evalInspectedWindow,
} from "../runtime/session";
import { assetWorker } from "../workers/client";
import {
  analyzeShaderMetadata,
  classifyShaderResource,
  decodeShaderContent,
  MAX_SHADER_BYTES,
  MAX_SHADER_TOTAL_BYTES,
  MAX_SHADERS,
  validateShaderSource,
} from "./analyze";

export interface ShaderCandidate {
  id: number;
  name: string;
  language: ShaderLanguage;
  stage: ShaderStage;
  confidence: "confirmed" | "inferred";
  sourceKind: ShaderEntry["sourceKind"];
  compileStatus?: ShaderCompileStatus;
  revision?: number;
  size: number | null;
  readable: boolean;
}

export interface ShaderSession {
  start: () => void;
  stop: () => void;
  dispose: () => void;
  scanDom: () => void;
  read: (candidate: ShaderCandidate) => Promise<ShaderEntry>;
  setRuntimeHook: (enabled: boolean) => Promise<boolean>;
  pollRuntimeHook: () => Promise<void>;
}

const SHADER_HOOK_KEY = "__frillens_shader_hook__";
const SHADER_HOOK_TTL_MS = 120_000;

const DOM_SHADER_SCAN = `(() => {
  const scripts = [];
  let total = 0;
  for (const el of Array.from(document.querySelectorAll("script[type]")).slice(0, 200)) {
    const type = (el.getAttribute("type") || "").toLowerCase().trim();
    if (!type.includes("shader") && !type.includes("glsl") && !type.includes("wgsl")) continue;
    const text = el.textContent || "";
    if (!text.trim() || text.length > 262144 || total + text.length > 1048576) continue;
    total += text.length;
    scripts.push({
      type,
      id: (el.id || "").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64),
      source: text,
    });
  }
  return scripts;
})()`;

function buildShaderHookInstallExpr(token: string): string {
  return buildTransactionalInstallExpression({
    globalKey: SHADER_HOOK_KEY,
    token,
    ttlMs: SHADER_HOOK_TTL_MS,
    setupBody: `
      const entries = [];
      const shaderMap = new WeakMap();
      let totalBytes = 0;
      let droppedCount = 0;
      const maxEntries = 40;
      const maxItemBytes = ${MAX_SHADER_BYTES};
      const maxTotalBytes = 1048576;

      const push = (language, stage, source, shaderObj) => {
        if (!state.isActive()) return;
        if (typeof source !== "string" || !source.trim()) return;
        if (entries.length >= maxEntries || source.length > maxItemBytes || totalBytes + source.length > maxTotalBytes) {
          droppedCount += 1;
          return;
        }
        totalBytes += source.length;
        const rec = { language, stage, source, compileStatus: "unobserved" };
        if (shaderObj && typeof shaderObj === "object") {
          shaderMap.set(shaderObj, rec);
        }
        entries.push(rec);
      };

      const wrapWebGL = (Ctor) => {
        if (typeof Ctor !== "function" || !Ctor.prototype) return;
        wrapMethod(Ctor.prototype, "shaderSource", {
          before(ctx, args) {
            const shader = args[0];
            const source = args[1];
            let stage = "unknown";
            if (shader && ctx && typeof ctx.getShaderParameter === "function" && typeof ctx.SHADER_TYPE === "number") {
              const st = ctx.getShaderParameter(shader, ctx.SHADER_TYPE);
              if (st === ctx.VERTEX_SHADER) stage = "vertex";
              else if (st === ctx.FRAGMENT_SHADER) stage = "fragment";
            }
            push("glsl", stage, source, shader);
          },
        });
        wrapMethod(Ctor.prototype, "compileShader", {
          after(ctx, args) {
            const shader = args[0];
            if (!shader || !ctx || typeof ctx.getShaderParameter !== "function" || typeof ctx.COMPILE_STATUS !== "number") return;
            const rec = shaderMap.get(shader);
            if (!rec) return;
            const ok = ctx.getShaderParameter(shader, ctx.COMPILE_STATUS);
            rec.compileStatus = ok === true ? "compiled" : ok === false ? "failed" : "unobserved";
          },
        });
      };

      wrapWebGL(window.WebGLRenderingContext);
      wrapWebGL(window.WebGL2RenderingContext);

      if (typeof window.GPUDevice === "function" && window.GPUDevice.prototype) {
        wrapMethod(window.GPUDevice.prototype, "createShaderModule", {
          before(_ctx, args) {
            const descriptor = args[0];
            if (descriptor && typeof descriptor.code === "string") {
              push("wgsl", "unknown", descriptor.code, null);
            }
          },
        });
      }

      state.drain = () => {
        const copy = entries.splice(0, entries.length);
        totalBytes = 0;
        const dropped = droppedCount;
        droppedCount = 0;
        return { entries: copy, droppedCount: dropped };
      };
    `,
  });
}

function buildDrainHookExpr(expectedToken: string): string {
  const keyLit = JSON.stringify(SHADER_HOOK_KEY);
  const tokenLit = JSON.stringify(expectedToken);
  return `(() => {
  const hook = window[${keyLit}];
  if (!hook?.active || hook.token !== ${tokenLit} || typeof hook.drain !== "function") {
    return { active: false, entries: [], droppedCount: 0 };
  }
  const drained = hook.drain();
  return { active: true, entries: drained.entries || [], droppedCount: drained.droppedCount || 0 };
})()`;
}

function record(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function shaderName(url: URL, language: ShaderLanguage): string {
  const leaf = url.pathname.split("/").pop() || `shader.${language}`;
  return leaf.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
}

function createToken(): string {
  return typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `tok-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function createShaderSession(
  onCandidates: (items: ShaderCandidate[]) => void,
  onActive: (active: boolean) => void,
  onHookState: (enabled: boolean) => void,
): ShaderSession {
  let active = false;
  let hookEnabled = false;
  let activeHookToken: string | null = null;
  let timeOrigin: number | null = null;
  let nextId = 0;

  const scope = createOperationScope();
  const serialize = createAsyncSerializer();
  const budget = new SessionResourceBudget({
    maxCacheBytes: MAX_SHADER_TOTAL_BYTES,
    maxPendingBytes: MAX_SHADER_TOTAL_BYTES,
    maxConcurrentReads: 4,
  });

  const candidates = new Map<number, ShaderCandidate>();
  const urls = new Map<string, number>();
  const networkMeta = new Map<number, { startedAt: number }>();
  const inlineKeys = new Set<string>();
  const resolvedCache = new Map<number, ShaderEntry>();
  const inFlightReads = new Map<number, Promise<ShaderEntry>>();
  const networkReaders = new Map<
    number,
    (cb: (content: string, encoding: string) => void) => void
  >();
  let pollTimer: ReturnType<typeof setTimeout> | null = null;

  function clearPollTimer() {
    if (pollTimer !== null) {
      scope.clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function schedulePoll() {
    clearPollTimer();
    if (!active || !hookEnabled || !activeHookToken) return;
    pollTimer = scope.setTimeout(() => {
      pollTimer = null;
      if (!active || !hookEnabled || !activeHookToken) return;
      void pollRuntimeHook().finally(() => {
        if (active && hookEnabled && activeHookToken) {
          schedulePoll();
        }
      });
    }, 1000);
  }

  function publish() {
    onCandidates([...candidates.values()]);
  }

  function acceptNetwork(rawEntry: unknown) {
    if (!active || timeOrigin === null || candidates.size >= MAX_SHADERS)
      return;
    const entry = record(rawEntry);
    const req = record(entry.request);
    const res = record(entry.response);
    const content = record(res.content);

    if (
      req.method !== "GET" ||
      typeof req.url !== "string" ||
      req.url.length > 8192 ||
      typeof res.status !== "number" ||
      res.status < 200 ||
      res.status >= 300 ||
      res.status === 206 ||
      typeof entry.getContent !== "function"
    ) {
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      return;
    }
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    ) {
      return;
    }
    url.hash = "";

    const startedAt =
      typeof entry.startedDateTime === "string"
        ? Date.parse(entry.startedDateTime)
        : Number.NaN;
    if (
      !Number.isFinite(startedAt) ||
      startedAt < Math.floor(timeOrigin) - 50
    ) {
      return;
    }

    const mime = typeof content.mimeType === "string" ? content.mimeType : "";
    const classification = classifyShaderResource(mime, url.pathname);
    if (!classification) return;

    const size =
      typeof content.size === "number" &&
      Number.isSafeInteger(content.size) &&
      content.size > 0
        ? content.size
        : null;
    const sanitizedUrl = sanitizeUrlForDiagnostics(url.href);
    const existingId = urls.get(url.href) ?? urls.get(sanitizedUrl);
    const existing =
      existingId !== undefined ? candidates.get(existingId) : undefined;
    const readable = size === null || (size > 0 && size <= MAX_SHADER_BYTES);

    if (existing) {
      const prevMeta = networkMeta.get(existing.id);
      if (readable && prevMeta && prevMeta.startedAt !== startedAt) {
        resolvedCache.delete(existing.id);
        budget.evict(`shader:${existing.id}`);
        networkMeta.set(existing.id, { startedAt });
        candidates.set(existing.id, {
          ...existing,
          size,
          readable: true,
          revision: (existing.revision ?? 1) + 1,
        });
        networkReaders.set(
          existing.id,
          (
            entry.getContent as (cb: (c: string, e: string) => void) => void
          ).bind(rawEntry),
        );
      }
      return;
    }

    const id = ++nextId;
    const item: ShaderCandidate = {
      id,
      name: shaderName(url, classification.language),
      language: classification.language,
      stage: classification.stageHint,
      confidence: classification.confidence,
      sourceKind: "network",
      compileStatus: "unobserved",
      revision: 1,
      size,
      readable,
    };
    urls.set(url.href, id);
    networkMeta.set(id, { startedAt });
    candidates.set(id, item);
    if (readable) {
      networkReaders.set(
        id,
        (entry.getContent as (cb: (c: string, e: string) => void) => void).bind(
          rawEntry,
        ),
      );
    }
  }

  function addInlineSource(
    name: string,
    language: ShaderLanguage,
    stageHint: ShaderStage,
    confidence: "confirmed" | "inferred",
    sourceKind: ShaderEntry["sourceKind"],
    source: string,
    compileStatus: ShaderCompileStatus = "unobserved",
  ) {
    if (candidates.size >= MAX_SHADERS) return;
    if (!validateShaderSource(source)) return;
    const meta = analyzeShaderMetadata(source, language, stageHint);
    const dedupKey = `${sourceKind}:${language}:${meta.stage}:${source}`;
    if (inlineKeys.has(dedupKey)) return;

    const id = ++nextId;
    const committed = budget.commit(`shader:${id}`, meta.size, "shader", {
      pinned: true,
      onEvict: () => {
        resolvedCache.delete(id);
      },
    });
    if (!committed) return;

    inlineKeys.add(dedupKey);
    const candidate: ShaderCandidate = {
      id,
      name,
      language,
      stage: meta.stage,
      confidence,
      sourceKind,
      compileStatus,
      revision: 1,
      size: meta.size,
      readable: true,
    };
    candidates.set(id, candidate);
    resolvedCache.set(id, {
      id,
      name,
      language,
      confidence,
      sourceKind,
      compileStatus,
      source,
      ...meta,
    });
  }

  function scanDom() {
    if (!active) return;
    const op = scope.begin();
    let settled = false;
    const timeout = op.setTimeout(() => {
      settled = true;
    }, 5000);
    chrome.devtools.inspectedWindow.eval(
      DOM_SHADER_SCAN,
      (result: unknown, exception: unknown) => {
        if (settled) return;
        settled = true;
        op.clearTimeout(timeout);
        if (!active || !op.isCurrent() || exception || !Array.isArray(result)) {
          return;
        }
        for (const raw of result.slice(0, MAX_SHADERS)) {
          const item = record(raw);
          const type = typeof item.type === "string" ? item.type : "";
          const source = typeof item.source === "string" ? item.source : "";
          const idAttr = typeof item.id === "string" ? item.id : "";
          const cls = classifyShaderResource(type, "");
          const language: ShaderLanguage =
            cls?.language ?? (type.includes("wgsl") ? "wgsl" : "glsl");
          const stageHint: ShaderStage = cls?.stageHint ?? "unknown";
          const name = idAttr
            ? `${idAttr}.${language}`
            : `script-${nextId + 1}.${language}`;
          addInlineSource(
            name,
            language,
            stageHint,
            "confirmed",
            "dom-script",
            source,
          );
        }
        publish();
      },
    );
  }

  function onRequest(entry: unknown) {
    acceptNetwork(entry);
    publish();
  }

  function stop() {
    clearPollTimer();
    scope.invalidate();
    active = false;
    timeOrigin = null;
    chrome.devtools.network.onRequestFinished.removeListener(onRequest);
    chrome.devtools.network.onNavigated.removeListener(stop);
    const tokenToUninstall = activeHookToken;
    if (hookEnabled || tokenToUninstall) {
      hookEnabled = false;
      activeHookToken = null;
      onHookState(false);
      if (tokenToUninstall) {
        void evalInspectedWindow(
          buildTransactionalUninstallExpression(
            SHADER_HOOK_KEY,
            tokenToUninstall,
          ),
          { timeoutMs: 3000 },
        ).catch(() => {});
      }
    }
    budget.clear();
    candidates.clear();
    urls.clear();
    networkMeta.clear();
    inlineKeys.clear();
    resolvedCache.clear();
    inFlightReads.clear();
    networkReaders.clear();
    onCandidates([]);
    onActive(false);
  }

  function start() {
    stop();
    active = true;
    const op = scope.begin();
    onActive(true);
    chrome.devtools.network.onRequestFinished.addListener(onRequest);
    chrome.devtools.network.onNavigated.addListener(stop);
    scope.setTimeout(stop, MAX_SESSION_MS);

    chrome.devtools.inspectedWindow.eval(
      "({ timeOrigin: performance.timeOrigin })",
      (result: unknown, exception: unknown) => {
        if (!active || !op.isCurrent()) return;
        const origin = record(result).timeOrigin;
        if (
          exception ||
          typeof origin !== "number" ||
          !Number.isFinite(origin) ||
          origin <= 0
        ) {
          stop();
          return;
        }
        timeOrigin = origin;
        chrome.devtools.network.getHAR((log) => {
          if (!active || !op.isCurrent()) return;
          const entries = Array.isArray(log?.entries) ? log.entries : [];
          for (const entry of entries.slice(-1000)) acceptNetwork(entry);
          publish();
          scanDom();
        });
      },
    );
  }

  function ingestRuntimeEntries(entries: unknown[]) {
    for (const raw of entries.slice(0, 40)) {
      const item = record(raw);
      const language: ShaderLanguage =
        item.language === "wgsl" ? "wgsl" : "glsl";
      const stage: ShaderStage =
        item.stage === "vertex" ||
        item.stage === "fragment" ||
        item.stage === "compute"
          ? item.stage
          : "unknown";
      const compileStatus: ShaderCompileStatus =
        item.compileStatus === "compiled" || item.compileStatus === "failed"
          ? item.compileStatus
          : "unobserved";
      const source = typeof item.source === "string" ? item.source : "";
      addInlineSource(
        `runtime-${nextId + 1}.${language}`,
        language,
        stage,
        "confirmed",
        "runtime-hook",
        source,
        compileStatus,
      );
    }
    publish();
  }

  function setRuntimeHook(enabled: boolean): Promise<boolean> {
    const op = scope.begin();
    return serialize(async () => {
      if (!active || !op.isCurrent()) return false;
      if (!enabled) {
        clearPollTimer();
        const tokenToRemove = activeHookToken;
        hookEnabled = false;
        activeHookToken = null;
        onHookState(false);
        if (tokenToRemove) {
          // Final drain before uninstalling so buffered runtime shaders are not lost.
          try {
            const drained = record(
              await evalInspectedWindow(buildDrainHookExpr(tokenToRemove), {
                timeoutMs: 3000,
              }),
            );
            if (active && op.isCurrent() && Array.isArray(drained.entries)) {
              ingestRuntimeEntries(drained.entries);
            }
          } catch {}
          await evalInspectedWindow(
            buildTransactionalUninstallExpression(
              SHADER_HOOK_KEY,
              tokenToRemove,
            ),
            { timeoutMs: 3000 },
          ).catch(() => {});
        }
        return false;
      }
      if (hookEnabled && activeHookToken) return true;
      const token = createToken();
      try {
        // Do not abort waiting on IPC before the page callback returns; if stopped
        // mid-flight we must still run token-scoped uninstall after install finishes.
        const res = record(
          await evalInspectedWindow(buildShaderHookInstallExpr(token), {
            timeoutMs: 5000,
          }),
        );
        if (!active || !op.isCurrent()) {
          if (res.ok === true) {
            void evalInspectedWindow(
              buildTransactionalUninstallExpression(SHADER_HOOK_KEY, token),
              { timeoutMs: 3000 },
            ).catch(() => {});
          }
          return false;
        }
        if (res.ok === true) {
          activeHookToken = token;
          hookEnabled = true;
          onHookState(true);
          schedulePoll();
          return true;
        }
        activeHookToken = null;
        hookEnabled = false;
        onHookState(false);
        return false;
      } catch {
        if (!active || !op.isCurrent()) {
          void evalInspectedWindow(
            buildTransactionalUninstallExpression(SHADER_HOOK_KEY, token),
            { timeoutMs: 3000 },
          ).catch(() => {});
        } else {
          activeHookToken = null;
          hookEnabled = false;
          onHookState(false);
        }
        return false;
      }
    });
  }

  async function pollRuntimeHook(): Promise<void> {
    if (!active || !hookEnabled || !activeHookToken) return;
    const token = activeHookToken;
    const op = scope.begin();
    try {
      const res = record(
        await evalInspectedWindow(buildDrainHookExpr(token), {
          timeoutMs: 5000,
          signal: op.signal,
        }),
      );
      if (!active || !op.isCurrent() || activeHookToken !== token) return;
      if (Array.isArray(res.entries) && res.entries.length > 0) {
        ingestRuntimeEntries(res.entries);
      }
      if (res.active !== true) {
        clearPollTimer();
        hookEnabled = false;
        activeHookToken = null;
        onHookState(false);
      }
    } catch {}
  }

  async function readUncached(
    candidate: ShaderCandidate,
  ): Promise<ShaderEntry> {
    const reader = networkReaders.get(candidate.id);
    if (!active || !reader) throw new Error("unavailable");
    const op = scope.begin();
    const reservation = budget.reserveRead(
      `shader:${candidate.id}`,
      candidate.size ?? MAX_SHADER_BYTES,
    );
    if (!reservation) {
      throw new Error("budget_exceeded");
    }
    try {
      const { content, encoding } = await new Promise<{
        content: string;
        encoding: string;
      }>((resolve, reject) => {
        let settled = false;
        const finish = (cb: () => void) => {
          if (settled) return;
          settled = true;
          op.clearTimeout(timer);
          op.signal.removeEventListener("abort", onAbort);
          cb();
        };
        const onAbort = () => finish(() => reject(new Error("unavailable")));
        const timer = op.setTimeout(() => {
          finish(() => reject(new Error("timeout")));
        }, 10000);
        op.signal.addEventListener("abort", onAbort, { once: true });
        try {
          reader((c, e) => {
            finish(() => {
              if (!active || !op.isCurrent()) {
                reject(new Error("unavailable"));
              } else {
                resolve({ content: c, encoding: e });
              }
            });
          });
        } catch (err) {
          finish(() => reject(err));
        }
      });

      if (!active || !op.isCurrent()) throw new Error("unavailable");
      const source = decodeShaderContent(content, encoding);
      const meta =
        typeof Worker === "undefined"
          ? analyzeShaderMetadata(source, candidate.language, candidate.stage)
          : await assetWorker.run(
              {
                operation: "shader.inspect",
                source,
                language: candidate.language,
                stage: candidate.stage,
              },
              op.signal,
            );
      if (!active || !op.isCurrent()) throw new Error("unavailable");
      const entry: ShaderEntry = {
        id: candidate.id,
        name: candidate.name,
        language: candidate.language,
        confidence: candidate.confidence,
        sourceKind: candidate.sourceKind,
        source,
        ...meta,
      };
      const committed = budget.commit(
        `shader:${candidate.id}`,
        meta.size,
        "shader",
        {
          onEvict: () => {
            resolvedCache.delete(candidate.id);
          },
        },
      );
      if (!committed) throw new Error("budget_exceeded");
      resolvedCache.set(candidate.id, entry);
      candidates.set(candidate.id, {
        ...candidate,
        stage: entry.stage,
        size: entry.size,
      });
      publish();
      return entry;
    } finally {
      reservation.release();
    }
  }

  async function read(candidate: ShaderCandidate): Promise<ShaderEntry> {
    const cached = resolvedCache.get(candidate.id);
    if (cached) {
      budget.touch(`shader:${candidate.id}`);
      return cached;
    }
    if (!active) throw new Error("unavailable");
    const existing = inFlightReads.get(candidate.id);
    if (existing) return existing;
    const promise = readUncached(candidate).finally(() => {
      inFlightReads.delete(candidate.id);
    });
    inFlightReads.set(candidate.id, promise);
    return promise;
  }

  return {
    start,
    stop,
    dispose: stop,
    scanDom,
    read,
    setRuntimeHook,
    pollRuntimeHook,
  };
}
