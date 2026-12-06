import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOTS = ["entrypoints", "components", "lib", "types", "config"];

/**
 * Explicit, independently reviewable architectural exceptions.
 * Every exception must be tracked and removed when its remediation PR lands.
 */
export const ARCHITECTURAL_EXCEPTIONS = {
  /**
   * `types/asset.ts` reuses pure SVG type definitions from `lib/assets/svg/types.ts` (type-only).
   */
  typesToLibTypeOnly: new Set(["types/asset.ts->lib/assets/svg/types.ts"]),

  /**
   * `lib/assets/binary-inspection.ts` imports `loadCore` from `lib/wasm/loader.ts`
   * (invoked by `lib/workers/asset.worker.ts`; `lib/video/inspection/video-metadata.ts`
   * should migrate to the worker client).
   */
  wasmLoaderNonWorker: new Set(["lib/assets/binary-inspection.ts"]),

  /**
   * `components/assets/quick-popup.tsx` calls `chrome.permissions.request` directly
   * for per-origin image retry; deferred until concurrent PR #141 merges.
   */
  uiDirectPermissionsRequest: new Set(["components/assets/quick-popup.tsx"]),
};

/**
 * Maximum line budgets for entrypoints (thin entrypoint invariant).
 */
export const ENTRYPOINT_LINE_LIMITS = {
  "entrypoints/background.ts": 150,
  default: 80,
};

/**
 * Growth ceilings for existing oversized modules to prevent unexplained expansion
 * while allowing bounded headroom for in-flight feature PRs (e.g. PR #141).
 */
export const OVERSIZED_FILE_CEILINGS = {
  "lib/assets/popup.ts": 3100,
  "components/assets/quick-popup.tsx": 2750,
  "lib/assets/model.ts": 2000,
  "lib/assets/devtools.ts": 1950,
  "lib/assets/dom.ts": 1500,
  "components/assets/asset-explorer.tsx": 1250,
};

/**
 * Strip JS/TS comments while preserving string literals and newlines
 * so static import/API scanners never trigger on comments.
 */
export function stripComments(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const next = src[i + 1];
    if (c === "/" && next === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
    } else if (c === '"' || c === "'" || c === "`") {
      const q = c;
      out += c;
      i++;
      while (i < n) {
        if (src[i] === "\\") {
          out += src[i] + (src[i + 1] ?? "");
          i += 2;
          continue;
        }
        out += src[i];
        if (src[i] === q) {
          i++;
          break;
        }
        i++;
      }
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/**
 * Extract static imports, re-exports, dynamic imports, and Worker URL references.
 */
export function extractImports(src) {
  const clean = stripComments(src);
  const results = [];

  const staticRe =
    /\b(import|export)\s+(type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"'\n]+)["']/g;
  for (const match of clean.matchAll(staticRe)) {
    const full = match[0];
    if (/^import\s*\(/.test(full)) continue;
    results.push({
      spec: match[3],
      isTypeOnly: Boolean(match[2]),
      kind: match[1],
    });
  }

  const dynamicRe = /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g;
  for (const match of clean.matchAll(dynamicRe)) {
    results.push({
      spec: match[1],
      isTypeOnly: false,
      kind: "dynamic",
    });
  }

  const workerUrlRe =
    /new\s+URL\s*\(\s*["']([^"'\n]+)["']\s*,\s*import\.meta\.url\s*\)/g;
  for (const match of clean.matchAll(workerUrlRe)) {
    results.push({
      spec: match[1],
      isTypeOnly: false,
      kind: "worker-url",
    });
  }

  return results;
}

function normalizePosix(p) {
  return p.split(path.sep).join("/");
}

export function resolveModulePath(fromFile, spec, fileSet) {
  let base = null;
  if (spec.startsWith("@/")) {
    base = spec.slice(2);
  } else if (spec.startsWith(".")) {
    base = normalizePosix(path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec)));
  } else if (spec.startsWith("#")) {
    return spec;
  } else {
    return null;
  }

  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
  ];
  for (const candidate of candidates) {
    if (fileSet.has(candidate)) return candidate;
  }
  return base;
}

export function layerOf(filePath) {
  if (filePath.startsWith("#")) return filePath;
  const parts = filePath.split("/");
  if (parts[0] === "lib" && parts.length > 2) return `lib/${parts[1]}`;
  return parts[0];
}

/**
 * Find all value-import strongly connected components with >1 node (circular dependencies)
 * using Tarjan's algorithm.
 */
export function findCircularDependencies(adjacency) {
  let currentIndex = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const stack = [];
  const cycles = [];

  function strongConnect(v) {
    indices.set(v, currentIndex);
    lowlink.set(v, currentIndex);
    currentIndex++;
    stack.push(v);
    onStack.add(v);

    for (const w of adjacency.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const component = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        component.push(w);
      } while (w !== v);
      if (component.length > 1) {
        cycles.push(component.sort());
      }
    }
  }

  for (const node of adjacency.keys()) {
    if (!indices.has(node)) strongConnect(node);
  }
  return cycles;
}

/**
 * Evaluate all architecture boundary invariants against a map of { relativePath -> sourceCode }.
 */
export function checkArchitectureRules(filesMap, options = {}) {
  const exceptions = options.exceptions ?? ARCHITECTURAL_EXCEPTIONS;
  const entrypointLimits = options.entrypointLimits ?? ENTRYPOINT_LINE_LIMITS;
  const oversizedCeilings = options.oversizedCeilings ?? OVERSIZED_FILE_CEILINGS;

  const fileSet = new Set(filesMap.keys());
  const violations = [];
  const adjacency = new Map();
  const layerEdges = new Map();

  for (const [file, src] of filesMap.entries()) {
    const cleanSrc = stripComments(src);
    const fromLayer = layerOf(file);
    const valueDeps = new Set();
    const isWorkerFile =
      fromLayer === "lib/workers" ||
      file.includes(".worker.") ||
      file.startsWith("lib/video/workers/");

    for (const imp of extractImports(src)) {
      // External package boundary checks
      if (
        (fromLayer.startsWith("lib/") || fromLayer === "types") &&
        (imp.spec === "react" || imp.spec === "react-dom" || imp.spec === "lucide-react")
      ) {
        violations.push({
          rule: "no-ui-package-in-domain",
          file,
          target: imp.spec,
          message: `${file} must not import UI package "${imp.spec}".`,
        });
      }

      const target = resolveModulePath(file, imp.spec, fileSet);
      if (!target) continue;
      const toLayer = layerOf(target);

      const matrixKey = `${fromLayer} -> ${toLayer}${imp.isTypeOnly ? " (type)" : ""}`;
      layerEdges.set(matrixKey, (layerEdges.get(matrixKey) ?? 0) + 1);

      if (!imp.isTypeOnly && fileSet.has(target)) {
        valueDeps.add(target);
      }

      // Rule 1: Domain logic (lib/**) must not import components/** or entrypoints/**
      if (
        (fromLayer === "lib" || fromLayer.startsWith("lib/")) &&
        (toLayer === "components" || toLayer === "entrypoints")
      ) {
        violations.push({
          rule: "domain-no-ui-import",
          file,
          target,
          message: `Domain module ${file} must not depend on ${target}.`,
        });
      }

      // Rule 2: Pure data contracts (types/**) must not import UI, entrypoints, or runtime lib code
      if (fromLayer === "types" && toLayer !== "types") {
        const edgeKey = `${file}->${target}`;
        const allowed = imp.isTypeOnly && exceptions.typesToLibTypeOnly.has(edgeKey);
        if (!allowed) {
          violations.push({
            rule: "types-must-be-pure",
            file,
            target,
            message: `Type contract ${file} must not depend on ${target} (${imp.isTypeOnly ? "type-only" : "value"} import).`,
          });
        }
      }

      // Rule 3: Workers must not import UI components or entrypoints
      if (isWorkerFile && (toLayer === "components" || toLayer === "entrypoints")) {
        violations.push({
          rule: "worker-no-ui-import",
          file,
          target,
          message: `Worker module ${file} must not import ${target}.`,
        });
      }

      // Rule 4: Rendering modules must not import components or entrypoints
      if (fromLayer === "lib/rendering" && (toLayer === "components" || toLayer === "entrypoints")) {
        violations.push({
          rule: "rendering-no-ui-import",
          file,
          target,
          message: `Rendering module ${file} must not import UI/entrypoint ${target}.`,
        });
      }

      // Rule 5: WASM loader initialization must stay in approved worker/wasm contexts
      if (target === "lib/wasm/loader.ts" && !imp.isTypeOnly) {
        const approved =
          fromLayer === "lib/wasm" ||
          fromLayer === "lib/workers" ||
          exceptions.wasmLoaderNonWorker.has(file);
        if (!approved) {
          violations.push({
            rule: "wasm-loader-context",
            file,
            target,
            message: `${file} must not import lib/wasm/loader.ts outside approved Worker/WASM contexts.`,
          });
        }
      }

      // Rule 6: lib/video must remain cleanly isolated (only lib/video, types, and designated adapter)
      if (
        fromLayer === "lib/video" &&
        toLayer !== "lib/video" &&
        toLayer !== "types" &&
        file !== "lib/video/adapters/asset-bridge.ts" &&
        !(file === "lib/video/inspection/video-metadata.ts" && target === "lib/assets/binary-inspection.ts")
      ) {
        violations.push({
          rule: "video-module-isolation",
          file,
          target,
          message: `Video module ${file} must integrate with ${target} through lib/video/adapters/asset-bridge.ts.`,
        });
      }
    }

    // Rule 7: Privileged chrome.scripting.executeScript must not be called from components/**
    if (fromLayer === "components" && /\bchrome\.scripting\.executeScript\b/.test(cleanSrc)) {
      violations.push({
        rule: "no-scripting-in-ui",
        file,
        target: "chrome.scripting.executeScript",
        message: `UI component ${file} must not call chrome.scripting.executeScript directly; use lib/ runtime adapters.`,
      });
    }

    // Rule 8: Privileged chrome.permissions.request must go through lib/runtime/quick-access.ts
    if (
      fromLayer === "components" &&
      /\bchrome\.permissions\.request\b/.test(cleanSrc) &&
      !exceptions.uiDirectPermissionsRequest.has(file)
    ) {
      violations.push({
        rule: "no-permissions-request-in-ui",
        file,
        target: "chrome.permissions.request",
        message: `UI component ${file} must not call chrome.permissions.request directly; route through lib/runtime/quick-access.ts.`,
      });
    }

    // Rule 9: Thin entrypoints
    if (fromLayer === "entrypoints") {
      const lines = src.split("\n").length;
      const limit = entrypointLimits[file] ?? entrypointLimits.default;
      if (lines > limit) {
        violations.push({
          rule: "thin-entrypoint",
          file,
          target: `${lines} lines`,
          message: `Entrypoint ${file} has ${lines} lines (limit: ${limit}). Move logic into components/ or lib/.`,
        });
      }
    }

    // Rule 10: Oversized-file growth guard
    if (Object.hasOwn(oversizedCeilings, file)) {
      const lines = src.split("\n").length;
      const ceiling = oversizedCeilings[file];
      if (lines > ceiling) {
        violations.push({
          rule: "oversized-file-growth",
          file,
          target: `${lines} lines`,
          message: `Oversized module ${file} grew to ${lines} lines (ceiling: ${ceiling}). Extract cohesive modules instead of expanding this file.`,
        });
      }
    }

    adjacency.set(file, [...valueDeps]);
  }

  // Rule 11: No value-import circular dependencies
  const cycles = findCircularDependencies(adjacency);
  for (const cycle of cycles) {
    violations.push({
      rule: "no-circular-dependency",
      file: cycle[0],
      target: cycle.join(" -> "),
      message: `Circular value-import dependency detected: ${cycle.join(" <-> ")}`,
    });
  }

  return {
    fileCount: filesMap.size,
    layerEdges,
    cycles,
    violations,
  };
}

export function loadWorkspaceFiles(rootDir, dirs = DEFAULT_ROOTS) {
  const filesMap = new Map();
  function walk(absDir) {
    if (!fs.existsSync(absDir)) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const fullPath = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
        const rel = normalizePosix(path.relative(rootDir, fullPath));
        filesMap.set(rel, fs.readFileSync(fullPath, "utf8"));
      }
    }
  }
  for (const dir of dirs) walk(path.join(rootDir, dir));
  return filesMap;
}

export function analyzeArchitecture(rootDir = process.cwd()) {
  const filesMap = loadWorkspaceFiles(rootDir);
  return checkArchitectureRules(filesMap);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = analyzeArchitecture(process.cwd());
  if (result.violations.length > 0) {
    console.error(`Architecture boundary check failed with ${result.violations.length} violation(s):`);
    for (const v of result.violations) {
      console.error(`  [${v.rule}] ${v.message}`);
    }
    process.exit(1);
  }
  console.log(
    `Architecture check passed: ${result.fileCount} modules verified, 0 circular dependencies, 0 boundary violations.`,
  );
}
