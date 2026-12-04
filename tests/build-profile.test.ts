import { describe, expect, it, vi } from "vitest";
import { buildProfile } from "../config/build-profile";
import {
  verifyProfileEntrypoints,
  verifyQuickExecutable,
} from "../config/package-policy";
import { devtoolsHelp as fullHelp } from "../lib/runtime/full-view";
import {
  devtoolsHelp,
  recordedResourceProvider,
  startRecordedResourceBroker,
} from "../lib/runtime/quick-profile";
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

  it("selects Full explicitly and keeps its outputs and capabilities separate", () => {
    const quick = createExtensionConfig();
    const full = createExtensionConfig("full");
    expect(full.filterEntrypoints).toEqual([
      "background",
      "popup",
      "sidepanel",
      "devtools",
      "panel",
    ]);
    expect(full.outDir).toBe(".output/full");
    expect(full.outDir).not.toBe(quick.outDir);
    expect(full.zip?.artifactTemplate).not.toBe(quick.zip?.artifactTemplate);
    expect(full.alias?.["#profile-background"]).not.toBe(
      quick.alias?.["#profile-background"],
    );
    expect(() => createExtensionConfig("devtools")).toThrow(
      "Unknown FrilLens build profile",
    );
    expect(() => createExtensionConfig("")).toThrow(
      "Unknown FrilLens build profile",
    );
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

  it("requires DevTools registration and recorded bridge provenance in Full", () => {
    const files = [...quickFiles, "devtools.html", "panel.html"];
    const manifest = { devtools_page: "devtools.html" };
    expect(() =>
      verifyProfileEntrypoints("full", manifest, files, fullModules),
    ).not.toThrow();
    expect(() => verifyProfileEntrypoints("full", manifest, files, [])).toThrow(
      "Missing Full module",
    );
    expect(() =>
      verifyProfileEntrypoints("full", manifest, quickFiles, fullModules),
    ).toThrow("Missing Full entrypoint");
  });

  it("provides no Quick background broker, recorded view transport or platform help lookup", () => {
    expect(startRecordedResourceBroker).toBeUndefined();
    expect(recordedResourceProvider).toBeUndefined();
    expect(devtoolsHelp).toBeUndefined();
  });

  it("localizes Full's platform shortcut and browser menu fallback", async () => {
    const getPlatformInfo = vi.fn().mockResolvedValue({ os: "mac" });
    const getMessage = vi.fn((key, value) =>
      [key, value].filter(Boolean).join(" "),
    );
    vi.stubGlobal("chrome", {
      runtime: { getPlatformInfo },
      i18n: { getMessage },
    });
    try {
      expect(fullHelp.hint(await fullHelp.shortcut())).toBe(
        "popupDevtoolsHint ⌘ + ⌥ + I",
      );
      expect(fullHelp.hint(null)).toBe("popupDevtoolsMenuHint");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
