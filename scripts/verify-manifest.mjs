import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";

const dir = ".output/chrome-mv3";
const manifest = JSON.parse(readFileSync(`${dir}/manifest.json`, "utf8"));
assert.equal(manifest.manifest_version, 3);
assert.equal(manifest.default_locale, "en");
assert.equal(
  manifest.content_security_policy?.extension_pages,
  "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';",
);
assert.ok(
  readdirSync(dir, { recursive: true }).some((name) =>
    /^assets\/MediaInfoModule-.*\.wasm$/.test(String(name)),
  ),
  "Missing packaged MediaInfo WASM",
);
for (const file of ["wasm/frillens.js", "wasm/frillens_bg.wasm"]) {
  assert.ok(existsSync(`${dir}/${file}`), `Missing packaged ${file}`);
}
assert.ok(readdirSync(`${dir}/assets`).some((name) => /^asset\.worker-.*\.js$/.test(name)));
const chunks = readdirSync(`${dir}/chunks`);
for (const prefix of ["model-viewer-", "texture-viewer-", "font-preview-", "three.module-", "HDRLoader-", "meshopt_decoder.module-"]) {
  assert.ok(chunks.some((name) => name.startsWith(prefix) && name.endsWith(".js")), `Missing local chunk ${prefix}`);
}
assert.equal(manifest.devtools_page, "devtools.html");
assert.equal(manifest.action?.default_popup, "popup.html");
assert.ok(existsSync(`${dir}/popup.html`));
assert.equal(manifest.side_panel?.default_path, "sidepanel.html");
assert.ok(existsSync(`${dir}/sidepanel.html`));
assert.ok(existsSync(`${dir}/devtools.html`));
assert.deepEqual(
  [...(manifest.permissions ?? [])].sort(),
  ["activeTab", "downloads", "scripting", "sidePanel", "storage"],
  "Unexpected permissions",
);
assert.deepEqual(
  [...(manifest.optional_host_permissions ?? [])].sort(),
  ["http://*/*", "https://*/*"],
  "Unexpected optional host permission patterns",
);
for (const key of [
  "optional_permissions",
  "host_permissions",
  "content_scripts",
  "web_accessible_resources",
]) {
  assert.equal(manifest[key]?.length ?? 0, 0, `Unexpected ${key}`);
}
assert.equal(typeof manifest.background?.service_worker, "string");
assert.ok(existsSync(`${dir}/${manifest.background.service_worker}`));
assert.equal(manifest.background?.persistent, undefined);
assert.ok(existsSync(`${dir}/panel.html`));
for (const size of [16, 32, 48, 128]) {
  const icon = manifest.icons?.[size];
  assert.equal(typeof icon, "string", `Missing ${size}px manifest icon`);
  assert.ok(existsSync(`${dir}/${icon}`), `Missing packaged ${size}px icon`);
}
const english = JSON.parse(readFileSync(`${dir}/_locales/en/messages.json`, "utf8"));
for (const locale of ["en", "ko", "ja"]) {
  const path = `${dir}/_locales/${locale}/messages.json`;
  assert.ok(existsSync(path));
  const messages = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(Object.keys(messages).sort(), Object.keys(english).sort(), `Locale keys differ in ${locale}`);
  for (const key of Object.keys(messages)) {
    assert.match(key, /^[a-zA-Z0-9_]+$/, `Invalid Chrome i18n key: ${key}`);
  }
}
console.log("Manifest and locale verification passed.");
