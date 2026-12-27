import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { buildProfile } from "../config/build-profile.ts";
import { packagedDecoderWasm } from "../config/local-decoder-manifest.ts";
import { verifyProfileEntrypoints, verifyQuickExecutable } from "../config/package-policy.ts";

const profile = buildProfile(process.argv[2]);
const { name, version } = JSON.parse(readFileSync("package.json", "utf8"));
const dir = join(profile.outDir, "chrome-mv3");
const archive = join(profile.outDir, `${name}-${version}-chrome${profile.archiveSuffix}.zip`);
const inventory = JSON.parse(readFileSync(`${dir}.inventory.json`, "utf8"));
assert.equal(inventory.profile, profile.name);
assert.deepEqual(inventory.entrypoints, [...profile.entrypoints].sort());

const files = readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((entry) => !entry.isDirectory())
  .map((entry) => {
    assert.ok(entry.isFile(), `Unexpected package file type: ${entry.name}`);
    return relative(dir, join(entry.parentPath, entry.name)).replaceAll("\\", "/");
  })
  .sort();
const fileSet = new Set(files);
const read = (file) => readFileSync(join(dir, file), "utf8");
const verifyFile = (file) => {
  assert.ok(fileSet.has(file), `Missing packaged ${file}`);
};
const manifest = JSON.parse(read("manifest.json"));
const executableBundles = new Set(inventory.chunks.map(({ file }) => file));
const modules = inventory.chunks.flatMap(({ modules }) => modules);
verifyProfileEntrypoints(profile.name, manifest, files, modules);
assert.deepEqual(files, Object.keys(inventory.hashes).sort(), "Unpacked files differ from build inventory");
for (const file of files) {
  assert.match(file, /^[a-zA-Z0-9._/-]+$/, `Unexpected package path: ${file}`);
  const bytes = readFileSync(join(dir, file));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), inventory.hashes[file], `Changed since build: ${file}`);
  if (!file.endsWith(".js")) continue;
  assert.ok(file === "wasm/frillens.js" || executableBundles.has(file), `Missing executable bundle provenance: ${file}`);
  const source = bytes.toString("utf8");
  if (profile.name === "quick") verifyQuickExecutable(file, source);
  if (/^assets\/_frillens_(?:basis|draco)-/.test(file)) {
    assert.doesNotMatch(source, /\b(?:eval|Function)\s*\(|\bnew\s+Function\b|\bimportScripts\s*\(/,
      `Dynamic executable decoder binding: ${file}`);
    assert.doesNotMatch(source, /\brequire\s*\(\s*["'](?:fs|path)["']\s*\)|__vite-browser-external/,
      `Unresolved Node.js dependency in decoder bundle: ${file}`);
  }
  assert.ok(!/^assets\/__vite-browser-external-/.test(file), `Unexpected browser external shim: ${file}`);
  assert.doesNotMatch(source, /(?:\b(?:import|importScripts|Worker|SharedWorker)\s*\(\s*|\bfrom\s*)["'](?:https?:)?\/\//, `Remote executable reference: ${file}`);
}
for (const { file } of inventory.chunks) verifyFile(file);

assert.equal(manifest.manifest_version, 3);
assert.equal(manifest.version, version, "Manifest/package version mismatch");
assert.equal(manifest.default_locale, "en");
assert.deepEqual(manifest.content_security_policy, {
  extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';",
});
assert.equal(manifest.action?.default_popup, "popup.html");
assert.equal(manifest.side_panel?.default_path, "sidepanel.html");
assert.deepEqual(manifest.background, { service_worker: "background.js" });
verifyFile("background.js");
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
for (const key of ["externally_connectable", "sandbox", "update_url"]) {
  assert.ok(!(key in manifest), `Unexpected ${key}`);
}

const pages = profile.entrypoints.filter((entry) => entry !== "background").map((entry) => `${entry}.html`);
assert.deepEqual(files.filter((file) => file.endsWith(".html")), pages.sort());
for (const page of pages) {
  const html = read(page);
  const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)];
  assert.ok(scripts.length > 0, `Missing entrypoint script: ${page}`);
  for (const [, attributes] of scripts) {
    const script = /\bsrc="\/?([^"]+)"/.exec(attributes)?.[1];
    assert.ok(script?.endsWith(".js"), `Expected a local script: ${page}`);
    verifyFile(script);
    assert.ok(executableBundles.has(script), `Missing entrypoint bundle provenance: ${script}`);
    if (page === "devtools.html") {
      assert.match(read(script), /\.devtools\.panels\.create\(/, "Missing browser panel registration");
    }
  }
  for (const [, href] of html.matchAll(/<link\b[^>]*\bhref="\/?([^"]+)"/gi)) {
    verifyFile(href);
  }
}
for (const pattern of [
  /^assets\/asset\.worker-.*\.js$/,
  /^chunks\/model-viewer-.*\.js$/,
  /^chunks\/texture-viewer-.*\.js$/,
  /^chunks\/font-preview-.*\.js$/,
  /^chunks\/texture-view-.*\.js$/,
  /^chunks\/meshopt_decoder\.module-.*\.js$/,
]) {
  assert.ok(files.some((file) => pattern.test(file)), `Missing local executable asset: ${pattern}`);
}
// The bundler names shared chunks after any member, so check provenance.
const threeChunks = inventory.chunks.filter(({ modules }) =>
  modules.some((module) => module.endsWith("node_modules/three/build/three.module.js")));
assert.equal(threeChunks.length, 1, "Expected one local Three.js chunk");
assert.match(threeChunks[0].file, /^chunks\/.*\.js$/, "Three.js must stay outside entrypoint bundles");
for (const file of ["wasm/frillens.js", "wasm/frillens_bg.wasm"]) verifyFile(file);
verifyFile("decoder-licenses.txt");
verifyFile("third-party-notices.txt");
const notices = read("third-party-notices.txt").split("\n");
const npmPackages = new Set(modules.flatMap((module) => {
  const marker = "node_modules/";
  const start = module.lastIndexOf(marker);
  if (start < 0) return [];
  const prefix = module.slice(0, start + marker.length);
  const name = module.slice(prefix.length).match(/^(@[^/]+\/[^/]+|[^/]+)/)?.[0];
  return name ? [`${prefix}${name}`] : [];
}));
npmPackages.add("node_modules/tailwindcss");
for (const path of npmPackages) {
  const { name, version } = JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
  const label = `npm ${name}@${version}`;
  assert.ok(notices.some((line) => line === label || line.startsWith(`${label} `)),
    `Missing third-party notice: ${label}`);
}
assert.ok(inventory.chunks.some(({ file }) => /^assets\/local-decoder\.worker-.*\.js$/.test(file)),
  "Missing static decoder module Worker");
for (const { wasm, wasmHash } of packagedDecoderWasm) {
  const stem = wasm.slice(0, -5);
  const decoderFiles = files.filter((file) => file.startsWith(`assets/${stem}-`) && file.endsWith(".wasm"));
  assert.equal(decoderFiles.length, 1, `Expected one version-matched ${wasm}`);
  assert.equal(inventory.hashes[decoderFiles[0]], wasmHash, `Unexpected ${wasm} bytes`);
}

for (const wasm of files.filter((file) => file.endsWith(".wasm"))) {
  assert.ok(WebAssembly.validate(readFileSync(join(dir, wasm))), `Invalid local WASM: ${wasm}`);
}
for (const size of [16, 32, 48, 128]) {
  const icon = manifest.icons?.[size];
  assert.equal(typeof icon, "string", `Missing ${size}px manifest icon`);
  verifyFile(icon.replace(/^\//, ""));
}
for (const icon of Object.values(manifest.action.default_icon)) {
  verifyFile(icon.replace(/^\//, ""));
}
const english = Object.keys(JSON.parse(read("_locales/en/messages.json"))).sort();
for (const locale of ["en", "ko", "ja"]) {
  const messages = JSON.parse(read(`_locales/${locale}/messages.json`));
  assert.deepEqual(Object.keys(messages).sort(), english, `Locale keys differ in ${locale}`);
  for (const key of english) assert.match(key, /^[a-zA-Z0-9_]+$/, `Invalid Chrome i18n key: ${key}`);
}

// Info-ZIP is a build-time tool. Compare the complete set and bytes without
// extracting paths to disk, including the actual packaged manifest.
const zipFiles = execFileSync("unzip", ["-Z1", archive], { encoding: "utf8" }).trimEnd().split(/\r?\n/);
assert.deepEqual(zipFiles.sort(), files, "Chrome ZIP entries differ from the unpacked package");
let unpackedBytes = 0;
for (const file of files) {
  const bytes = execFileSync("unzip", ["-p", archive, file], { maxBuffer: 16 * 1024 * 1024 });
  if (file === "manifest.json") assert.deepEqual(JSON.parse(bytes.toString("utf8")), manifest);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), inventory.hashes[file], `Chrome ZIP bytes differ: ${file}`);
  unpackedBytes += bytes.length;
}
console.log(`${profile.name}: ${dir} (${unpackedBytes} bytes), ${archive} (${statSync(archive).size} bytes), ${files.length} verified files.`);
