import assert from "node:assert/strict";
import type { BuildProfile } from "./build-profile";

const devtoolsEntry = /(?:^|\/)(?:devtools|panel)(?:-[\w-]+)?\.(?:html|js)$/;
const devtoolsModule =
  /^(?:entrypoints\/(?:devtools|panel)\/|components\/(?:panel\.tsx|assets\/asset-explorer\.tsx|(?:elements|motion|shaders|gpu)\/)|lib\/(?:assets\/(?:devtools|quick-recorded|recorded-resource)\.ts|runtime\/(?:devtools-controls|bridge-broker|resource-bridge|full-background|full-view)\.ts|gpu\/devtools\.ts|shaders\/(?:devtools|worker|analyze)\.ts|(?:elements|motion)\/inspect\.ts))/;
const devtoolsExecutable =
  /\.devtools\.(?:inspectedWindow|network|panels)\b|["'`](?:frillens-recorded-resources|frillens-recorded-request|frillens-devtools-status|popupDevtoolsHint|popupDevtoolsMenuHint)["'`]/;

const videoModule =
  /^(?:lib\/video\/|lib\/wasm\/iso\.ts|lib\/assets\/(?:stream-media|media-processing|blob-reader)\.ts|components\/video\/|components\/assets\/(?:video-preview|audio-preview)\.tsx)/;

export function verifyProfileEntrypoints(
  profile: BuildProfile,
  manifest: Record<string, unknown>,
  files: string[],
  modules: string[],
) {
  assert.equal(profile, "quick");
  assert.ok(
    !("devtools_page" in manifest),
    "Quick manifest registers DevTools",
  );
  for (const file of files) {
    assert.ok(
      !/(?:^|\/)MediaInfoModule(?:[-.]|$)/i.test(file),
      `MediaInfo asset in Quick: ${file}`,
    );
    assert.ok(
      !devtoolsEntry.test(file),
      `DevTools entrypoint in Quick: ${file}`,
    );
    assert.ok(
      !/(?:^|\/)media-processing\.worker[-.]/.test(file),
      `Video worker in Quick: ${file}`,
    );
  }
  for (const module of modules) {
    assert.ok(
      !/(?:^|\/)mediainfo\.js(?:\/|@|$)/i.test(module),
      `MediaInfo module in Quick: ${module}`,
    );
    assert.ok(
      !devtoolsModule.test(module),
      `DevTools module in Quick: ${module}`,
    );
    assert.ok(!videoModule.test(module), `Video module in Quick: ${module}`);
  }
}

// Check emitted code in addition to WXT and Worker chunk provenance.
export function verifyQuickExecutable(file: string, source: string) {
  assert.doesNotMatch(
    source,
    /["'`](?:media\.stream|media\.validate|media\.inspect)["'`]|\b(?:IsoValidation|WaveValidation|Mp3Validation)\b/,
    `Retired media executable in Quick: ${file}`,
  );
  assert.ok(
    !devtoolsExecutable.test(source) &&
      !(
        /^assets\/asset\.worker-/.test(file) &&
        /["'`]shader\.inspect["'`]/.test(source)
      ),
    `DevTools executable in Quick: ${file}`,
  );
}
