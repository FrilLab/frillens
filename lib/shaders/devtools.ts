import type {
  ShaderEntry,
  ShaderLanguage,
  ShaderStage,
} from "../../types/shader";
import { MAX_SESSION_MS } from "../assets/resource";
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

const INSTALL_RUNTIME_HOOK = `(() => {
  const key = "__frillens_shader_hook__";
  if (window[key]?.active) return { ok: true };
  const restores = [];
  const entries = [];
  let totalBytes = 0;
  const maxEntries = 40;
  const maxItemBytes = 65536;
  const maxTotalBytes = 524288;

  const push = (language, stage, source) => {
    if (typeof source !== "string" || !source.trim()) return;
    if (entries.length >= maxEntries || source.length > maxItemBytes) return;
    if (totalBytes + source.length > maxTotalBytes) return;
    totalBytes += source.length;
    entries.push({ language, stage, source });
  };

  const wrapWebGL = (Ctor) => {
    if (typeof Ctor !== "function" || !Ctor.prototype?.shaderSource) return;
    const desc = Object.getOwnPropertyDescriptor(Ctor.prototype, "shaderSource");
    if (!desc || !desc.configurable || typeof desc.value !== "function") return;
    const orig = desc.value;
    Ctor.prototype.shaderSource = function(shader, source) {
      try {
        let stage = "unknown";
        if (shader && typeof this.getShaderParameter === "function" && typeof this.SHADER_TYPE === "number") {
          const st = this.getShaderParameter(shader, this.SHADER_TYPE);
          if (st === this.VERTEX_SHADER) stage = "vertex";
          else if (st === this.FRAGMENT_SHADER) stage = "fragment";
        }
        push("glsl", stage, source);
      } catch {}
      return orig.apply(this, arguments);
    };
    restores.push(() => { Ctor.prototype.shaderSource = orig; });
  };

  wrapWebGL(window.WebGLRenderingContext);
  wrapWebGL(window.WebGL2RenderingContext);

  if (typeof window.GPUDevice === "function" && window.GPUDevice.prototype?.createShaderModule) {
    const desc = Object.getOwnPropertyDescriptor(window.GPUDevice.prototype, "createShaderModule");
    if (desc && desc.configurable && typeof desc.value === "function") {
      const orig = desc.value;
      window.GPUDevice.prototype.createShaderModule = function(descriptor) {
        try {
          if (descriptor && typeof descriptor.code === "string") {
            push("wgsl", "unknown", descriptor.code);
          }
        } catch {}
        return orig.apply(this, arguments);
      };
      restores.push(() => { window.GPUDevice.prototype.createShaderModule = orig; });
    }
  }

  const timer = setTimeout(() => {
    window[key]?.uninstall?.();
  }, 120000);

  window[key] = {
    active: true,
    drain() {
      const copy = entries.splice(0, entries.length);
      totalBytes = 0;
      return copy;
    },
    uninstall() {
      clearTimeout(timer);
      for (const fn of restores) {
        try { fn(); } catch {}
      }
      this.active = false;
      delete window[key];
    },
  };
  return { ok: restores.length > 0 };
})()`;

const DRAIN_RUNTIME_HOOK = `(() => {
  const hook = window["__frillens_shader_hook__"];
  if (!hook?.active) return { active: false, entries: [] };
  return { active: true, entries: hook.drain() };
})()`;

const UNINSTALL_RUNTIME_HOOK = `(() => {
  window["__frillens_shader_hook__"]?.uninstall?.();
  return { ok: true };
})()`;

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

function record(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function shaderName(url: URL, language: ShaderLanguage): string {
  const leaf = url.pathname.split("/").pop() || `shader.${language}`;
  return leaf.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
}

export function createShaderSession(
  onCandidates: (items: ShaderCandidate[]) => void,
  onActive: (active: boolean) => void,
  onHookState: (enabled: boolean) => void,
): ShaderSession {
  let active = false;
  let hookEnabled = false;
  let generation = 0;
  let timeOrigin: number | null = null;
  let nextId = 0;
  let sessionTimer: ReturnType<typeof setTimeout> | undefined;
  let totalBytes = 0;

  const candidates = new Map<number, ShaderCandidate>();
  const urls = new Map<string, number>();
  const inlineKeys = new Set<string>();
  const resolvedCache = new Map<number, ShaderEntry>();
  const networkReaders = new Map<
    number,
    (cb: (content: string, encoding: string) => void) => void
  >();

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
    if (urls.has(url.href)) return;

    const id = ++nextId;
    const readable = size !== null && size > 0 && size <= MAX_SHADER_BYTES;
    const item: ShaderCandidate = {
      id,
      name: shaderName(url, classification.language),
      language: classification.language,
      stage: classification.stageHint,
      confidence: classification.confidence,
      sourceKind: "network",
      size,
      readable,
    };
    urls.set(url.href, id);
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
  ) {
    if (candidates.size >= MAX_SHADERS) return;
    if (!validateShaderSource(source)) return;
    const meta = analyzeShaderMetadata(source, language, stageHint);
    if (totalBytes + meta.size > MAX_SHADER_TOTAL_BYTES) return;
    const dedupKey = `${language}:${source}`;
    if (inlineKeys.has(dedupKey)) return;
    inlineKeys.add(dedupKey);
    totalBytes += meta.size;

    const id = ++nextId;
    const candidate: ShaderCandidate = {
      id,
      name,
      language,
      stage: meta.stage,
      confidence,
      sourceKind,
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
      source,
      ...meta,
    });
  }

  function scanDom() {
    if (!active) return;
    const rev = generation;
    chrome.devtools.inspectedWindow.eval(
      DOM_SHADER_SCAN,
      (result: unknown, exception: unknown) => {
        if (
          !active ||
          rev !== generation ||
          exception ||
          !Array.isArray(result)
        ) {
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
    generation += 1;
    active = false;
    timeOrigin = null;
    totalBytes = 0;
    if (sessionTimer !== undefined) clearTimeout(sessionTimer);
    sessionTimer = undefined;
    chrome.devtools.network.onRequestFinished.removeListener(onRequest);
    chrome.devtools.network.onNavigated.removeListener(stop);
    if (hookEnabled) {
      hookEnabled = false;
      onHookState(false);
      void evalExpr(UNINSTALL_RUNTIME_HOOK).catch(() => {});
    }
    candidates.clear();
    urls.clear();
    inlineKeys.clear();
    resolvedCache.clear();
    networkReaders.clear();
    onCandidates([]);
    onActive(false);
  }

  function start() {
    stop();
    active = true;
    const rev = generation;
    onActive(true);
    chrome.devtools.network.onRequestFinished.addListener(onRequest);
    chrome.devtools.network.onNavigated.addListener(stop);
    sessionTimer = setTimeout(stop, MAX_SESSION_MS);
    chrome.devtools.inspectedWindow.eval(
      "({ timeOrigin: performance.timeOrigin })",
      (result: unknown, exception: unknown) => {
        if (!active || rev !== generation) return;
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
          if (!active || rev !== generation) return;
          const entries = Array.isArray(log?.entries) ? log.entries : [];
          for (const entry of entries.slice(-1000)) acceptNetwork(entry);
          publish();
          scanDom();
        });
      },
    );
  }

  async function setRuntimeHook(enabled: boolean): Promise<boolean> {
    if (!active) return false;
    if (!enabled) {
      hookEnabled = false;
      onHookState(false);
      await evalExpr(UNINSTALL_RUNTIME_HOOK).catch(() => {});
      return false;
    }
    try {
      const res = record(await evalExpr(INSTALL_RUNTIME_HOOK));
      hookEnabled = res.ok === true;
      onHookState(hookEnabled);
      return hookEnabled;
    } catch {
      hookEnabled = false;
      onHookState(false);
      return false;
    }
  }

  async function pollRuntimeHook(): Promise<void> {
    if (!active || !hookEnabled) return;
    const rev = generation;
    try {
      const res = record(await evalExpr(DRAIN_RUNTIME_HOOK));
      if (!active || rev !== generation) return;
      if (res.active !== true) {
        hookEnabled = false;
        onHookState(false);
        return;
      }
      if (Array.isArray(res.entries)) {
        for (const raw of res.entries.slice(0, 40)) {
          const item = record(raw);
          const language: ShaderLanguage =
            item.language === "wgsl" ? "wgsl" : "glsl";
          const stage: ShaderStage =
            item.stage === "vertex" ||
            item.stage === "fragment" ||
            item.stage === "compute"
              ? item.stage
              : "unknown";
          const source = typeof item.source === "string" ? item.source : "";
          addInlineSource(
            `runtime-${nextId + 1}.${language}`,
            language,
            stage,
            "confirmed",
            "runtime-hook",
            source,
          );
        }
        publish();
      }
    } catch {}
  }

  async function read(candidate: ShaderCandidate): Promise<ShaderEntry> {
    const cached = resolvedCache.get(candidate.id);
    if (cached) return cached;
    const reader = networkReaders.get(candidate.id);
    if (!active || !reader) throw new Error("unavailable");
    const rev = generation;
    return new Promise((resolve, reject) => {
      let expired = false;
      const timeout = setTimeout(() => {
        expired = true;
        reject(new Error("timeout"));
      }, 10000);
      try {
        reader((content, encoding) => {
          clearTimeout(timeout);
          if (expired) return;
          if (!active || rev !== generation) {
            reject(new Error("unavailable"));
            return;
          }
          try {
            const source = decodeShaderContent(content, encoding);
            const meta = analyzeShaderMetadata(
              source,
              candidate.language,
              candidate.stage,
            );
            const entry: ShaderEntry = {
              id: candidate.id,
              name: candidate.name,
              language: candidate.language,
              confidence: candidate.confidence,
              sourceKind: candidate.sourceKind,
              source,
              ...meta,
            };
            resolvedCache.set(candidate.id, entry);
            candidates.set(candidate.id, {
              ...candidate,
              stage: entry.stage,
              size: entry.size,
            });
            publish();
            resolve(entry);
          } catch (error) {
            reject(error);
          }
        });
      } catch (error) {
        clearTimeout(timeout);
        reject(error);
      }
    });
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
