import { describe, expect, it } from "vitest";
import {
  analyzeArchitecture,
  checkArchitectureRules,
  findCircularDependencies,
} from "../scripts/verify-architecture.mjs";

describe("Architecture boundary enforcement", () => {
  it("passes on the real repository with zero violations and zero cycles", () => {
    const result = analyzeArchitecture(process.cwd());
    expect(result.fileCount).toBeGreaterThan(100);
    expect(result.cycles).toEqual([]);
    expect(result.violations).toEqual([]);
  });

  it("rejects domain modules importing React or UI components", () => {
    const files = new Map([
      ["components/assets/card.tsx", "export const Card = () => null;"],
      [
        "lib/assets/bad-domain.ts",
        `import React from "react";\nimport { Card } from "../../components/assets/card";\nexport const x = [React, Card];`,
      ],
    ]);
    const result = checkArchitectureRules(files);
    const rules = result.violations.map((v) => v.rule);
    expect(rules).toContain("no-ui-package-in-domain");
    expect(rules).toContain("domain-no-ui-import");
  });

  it("rejects pure type contracts importing UI or runtime domain code", () => {
    const files = new Map([
      ["lib/assets/runtime.ts", "export const helper = () => 1;"],
      [
        "types/bad-contract.ts",
        `import { helper } from "../lib/assets/runtime";\nexport const v = helper();`,
      ],
    ]);
    const result = checkArchitectureRules(files);
    expect(result.violations.map((v) => v.rule)).toContain(
      "types-must-be-pure",
    );
  });

  it("rejects workers importing UI components or entrypoints", () => {
    const files = new Map([
      ["components/panel.tsx", "export const Panel = () => null;"],
      [
        "lib/workers/bad.worker.ts",
        `import { Panel } from "../../components/panel";\nexport const p = Panel;`,
      ],
    ]);
    const result = checkArchitectureRules(files);
    expect(result.violations.map((v) => v.rule)).toContain(
      "worker-no-ui-import",
    );
  });

  it("rejects rendering modules controlling Popup or Side Panel UI", () => {
    const files = new Map([
      [
        "components/assets/quick-popup.tsx",
        "export const QuickPopup = () => null;",
      ],
      [
        "lib/rendering/bad-renderer.ts",
        `import { QuickPopup } from "../../components/assets/quick-popup";\nexport const q = QuickPopup;`,
      ],
    ]);
    const result = checkArchitectureRules(files);
    expect(result.violations.map((v) => v.rule)).toContain(
      "rendering-no-ui-import",
    );
  });

  it("rejects WASM loader initialization outside approved Worker/WASM contexts", () => {
    const files = new Map([
      ["lib/wasm/loader.ts", "export const loadCore = async () => ({});"],
      [
        "components/assets/bad-wasm-ui.tsx",
        `import { loadCore } from "../../lib/wasm/loader";\nexport const run = loadCore;`,
      ],
      [
        "lib/runtime/bad-wasm-bg.ts",
        `import { loadCore } from "../wasm/loader";\nexport const run = loadCore;`,
      ],
    ]);
    const result = checkArchitectureRules(files);
    const wasmViolations = result.violations.filter(
      (v) => v.rule === "wasm-loader-context",
    );
    expect(wasmViolations).toHaveLength(2);
  });

  it("rejects privileged chrome.scripting.executeScript and unapproved chrome.permissions.request in UI", () => {
    const files = new Map([
      [
        "components/assets/bad-privileged.tsx",
        `export async function run(tabId: number) {\n  await chrome.scripting.executeScript({ target: { tabId }, func: () => null });\n  await chrome.permissions.request({ origins: ["https://example.com/*"] });\n}`,
      ],
    ]);
    const result = checkArchitectureRules(files);
    const rules = result.violations.map((v) => v.rule);
    expect(rules).toContain("no-scripting-in-ui");
    expect(rules).toContain("no-permissions-request-in-ui");
  });

  it("rejects new circular value-import dependencies", () => {
    const files = new Map([
      [
        "lib/assets/a.ts",
        `import { b } from "./b";\nexport const a = () => b();`,
      ],
      [
        "lib/assets/b.ts",
        `import { a } from "./a";\nexport const b = () => a();`,
      ],
    ]);
    const result = checkArchitectureRules(files);
    expect(result.cycles).toEqual([["lib/assets/a.ts", "lib/assets/b.ts"]]);
    expect(result.violations.map((v) => v.rule)).toContain(
      "no-circular-dependency",
    );
  });

  it("ignores comment-only mentions of forbidden APIs or imports", () => {
    const files = new Map([
      [
        "components/assets/safe-comment.tsx",
        `// Never call chrome.scripting.executeScript or chrome.permissions.request here\n/* import { loadCore } from "../../lib/wasm/loader"; */\nexport const Safe = () => null;`,
      ],
    ]);
    const result = checkArchitectureRules(files);
    expect(result.violations).toEqual([]);
  });

  it("enforces thin entrypoint and oversized-file growth limits", () => {
    const bigEntrypoint = Array.from(
      { length: 90 },
      (_, i) => `export const l${i} = ${i};`,
    ).join("\n");
    const files = new Map([["entrypoints/popup/main.tsx", bigEntrypoint]]);
    const result = checkArchitectureRules(files);
    expect(result.violations.map((v) => v.rule)).toContain("thin-entrypoint");
  });

  it("detects multi-node cycles in findCircularDependencies", () => {
    const adj = new Map([
      ["a", ["b"]],
      ["b", ["c"]],
      ["c", ["a"]],
      ["d", ["e"]],
      ["e", []],
    ]);
    expect(findCircularDependencies(adj)).toEqual([["a", "b", "c"]]);
  });
});
