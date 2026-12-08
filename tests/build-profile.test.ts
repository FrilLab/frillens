import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildProfile } from "../config/build-profile";
import { localDecoderLibrary } from "../config/local-decoder-manifest";
import {
  patchMediaInfoWasmFallback,
  stripNodeBranch,
} from "../config/local-decoders";
import {
  verifyProfileEntrypoints,
  verifyQuickExecutable,
} from "../config/package-policy";
import { createExtensionConfig } from "../wxt.config";

describe("extension build profiles", () => {
  const quickFiles = ["background.js", "popup.html", "sidepanel.html"];
  const fullModules = [
    "entrypoints/devtools/main.ts",
    "entrypoints/panel/main.tsx",
    "lib/assets/quick-recorded.ts",
    "lib/runtime/bridge-broker.ts",
    "lib/runtime/full-view.ts",
    "lib/shaders/worker.ts",
  ];

  it("defaults to Quick with its own entrypoint allowlist and artifact roots", () => {
    expect(buildProfile()).toMatchObject({
      name: "quick",
      entrypoints: ["background", "popup", "sidepanel"],
      outDir: ".output",
      archiveSuffix: "",
    });
    expect(createExtensionConfig().filterEntrypoints).toEqual(
      buildProfile("quick").entrypoints,
    );
  });

  it("rejects the retired Full build", () => {
    expect(() => buildProfile("full")).toThrow();
  });

  it("rejects DevTools pages, bundles and graph modules in Quick", () => {
    expect(() =>
      verifyProfileEntrypoints("quick", {}, quickFiles, []),
    ).not.toThrow();
    expect(() =>
      verifyProfileEntrypoints(
        "quick",
        { devtools_page: null },
        quickFiles,
        [],
      ),
    ).toThrow("registers DevTools");
    for (const file of [
      "panel.html",
      "devtools.html",
      "chunks/devtools-a_b.js",
      "chunks/panel-x.js",
    ]) {
      expect(() =>
        verifyProfileEntrypoints("quick", {}, [...quickFiles, file], []),
      ).toThrow(file);
    }
    for (const module of [
      ...fullModules,
      "components/motion/motion-inspector.tsx",
    ]) {
      expect(() =>
        verifyProfileEntrypoints("quick", {}, quickFiles, [module]),
      ).toThrow(module);
    }
    expect(() =>
      verifyQuickExecutable(
        "assets/worker.js",
        'chrome.runtime.sendMessage({type:"frillens-recorded-request"})',
      ),
    ).toThrow("DevTools executable");
  });

  it("rejects advanced video modules in the public package", () => {
    expect(() =>
      verifyProfileEntrypoints("quick", {}, quickFiles, [
        "lib/video/download/live-recorder.ts",
      ]),
    ).toThrow();
  });

  it("strips Node.js fs/path branches from pinned Draco and Basis glue and fails closed on drift", () => {
    for (const key of ["frillens:draco", "frillens:basis"] as const) {
      const decoder = localDecoderLibrary[key];
      const gluePath = fileURLToPath(
        import.meta.resolve(`three/addons/libs/${decoder.base}${decoder.glue}`),
      );
      const raw = readFileSync(gluePath, "utf8");
      const stripped = stripNodeBranch(raw, key);
      expect(stripped).not.toMatch(/\brequire\s*\(\s*["'](?:fs|path)["']\s*\)/);
      expect(stripped).not.toContain("__dirname");
      expect(() => stripNodeBranch("console.log('drifted')", key)).toThrow(
        `Unexpected Node.js branch in ${key}`,
      );
    }
  });

  it("replaces unreachable MediaInfoModule.wasm URL fallback with fail-closed error", () => {
    const mediaInfoRoot = dirname(
      fileURLToPath(import.meta.resolve("mediainfo.js/package.json")),
    );
    const mediaInfoPath = join(mediaInfoRoot, "dist/esm-bundle/index.js");
    const raw = readFileSync(mediaInfoPath, "utf8");
    const patched = patchMediaInfoWasmFallback(raw);
    expect(patched).not.toContain(
      "new URL('MediaInfoModule.wasm', import.meta.url)",
    );
    expect(patched).toContain(
      "if (Module['locateFile']) return locateFile('MediaInfoModule.wasm')",
    );
    expect(patched).toContain(
      "throw new Error('MediaInfoModule.wasm requires locateFile')",
    );
    expect(() => patchMediaInfoWasmFallback("function other() {}")).toThrow(
      "Unexpected mediainfo.js findWasmBinary() fallback structure",
    );
  });
});
