import assert from "node:assert/strict";
import type { BuildProfile } from "./build-profile";

const devtoolsEntry = /(?:^|\/)(?:devtools|panel)(?:-[\w-]+)?\.(?:html|js)$/;
const devtoolsModule =
  /^(?:entrypoints\/(?:devtools|panel)\/|components\/(?:panel\.tsx|assets\/asset-explorer\.tsx|(?:elements|motion|shaders|gpu)\/)|lib\/(?:assets\/(?:devtools|quick-recorded|recorded-resource)\.ts|runtime\/(?:devtools-controls|bridge-broker|resource-bridge|full-background|full-view)\.ts|gpu\/devtools\.ts|shaders\/(?:devtools|worker|analyze)\.ts|(?:elements|motion)\/inspect\.ts))/;
const devtoolsExecutable =
  /\.devtools\.(?:inspectedWindow|network|panels)\b|["'`](?:frillens-recorded-resources|frillens-recorded-request|frillens-devtools-status|popupDevtoolsHint|popupDevtoolsMenuHint)["'`]/;

export function verifyProfileEntrypoints(
  profile: BuildProfile,
  manifest: Record<string, unknown>,
  files: string[],
  modules: string[],
) {
  if (profile === "quick") {
    assert.ok(
      !("devtools_page" in manifest),
      "Quick manifest registers DevTools",
    );
    for (const file of files) {
      assert.ok(
        !devtoolsEntry.test(file),
        `DevTools entrypoint in Quick: ${file}`,
      );
    }
    for (const module of modules) {
      assert.ok(
        !devtoolsModule.test(module),
        `DevTools module in Quick: ${module}`,
      );
    }
    return;
  }
  assert.equal(manifest.devtools_page, "devtools.html");
  for (const file of ["devtools.html", "panel.html"]) {
    assert.ok(files.includes(file), `Missing Full entrypoint: ${file}`);
  }
  for (const module of [
    "entrypoints/devtools/main.ts",
    "entrypoints/panel/main.tsx",
    "lib/assets/quick-recorded.ts",
    "lib/runtime/bridge-broker.ts",
    "lib/runtime/full-view.ts",
    "lib/shaders/worker.ts",
  ]) {
    assert.ok(modules.includes(module), `Missing Full module: ${module}`);
  }
}

// Check emitted code in addition to WXT and Worker chunk provenance.
export function verifyQuickExecutable(file: string, source: string) {
  assert.ok(
    !devtoolsExecutable.test(source) &&
      !(
        /^assets\/asset\.worker-/.test(file) &&
        /["'`]shader\.inspect["'`]/.test(source)
      ),
    `DevTools executable in Quick: ${file}`,
  );
}
