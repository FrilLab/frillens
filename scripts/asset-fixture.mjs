import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { createCompressedFixtures, createFixtureAssets, createMaterialCardFixture, createSequenceArchiveFixture, createSequenceFixture, makeLargeFixtureGlb, sha256 } from "./fixtures/assets.mjs";

const svg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="#1186ce"/></svg>';

const vertShader = `attribute vec2 a_pos;
uniform vec2 u_scale;
void main() {
  gl_Position = vec4(a_pos * u_scale, 0.0, 1.0);
}`;

const fragShader = `precision mediump float;
uniform vec4 u_color;
void main() {
  gl_FragColor = u_color;
}`;

const gl2VertShader = `#version 300 es
layout(location = 0) in vec2 a_pos;
uniform vec2 u_scale;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos * u_scale, 0.0, 1.0);
}`;

const gl2FragShader = `#version 300 es
precision mediump float;
in vec2 v_uv;
uniform vec4 u_color;
layout(location = 0) out vec4 fragColor;
void main() {
  fragColor = vec4(u_color.rgb * (0.6 + 0.4 * v_uv.x), u_color.a);
}`;

const wgslShader = `struct Uniforms { color: vec4<f32> };
@group(0) @binding(0) var<uniform> u: Uniforms;
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
  return vec4<f32>(0.0, 0.0, 0.0, 1.0);
}
@fragment
fn fs_main() -> @location(0) vec4<f32> {
  return u.color;
}
@compute @workgroup_size(4)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {}`;

const designSvg = `<svg width="142" height="142" viewBox="0 0 142 142" fill="none" xmlns="http://www.w3.org/2000/svg">
<g filter="url(#design-shadow)"><circle cx="71" cy="65" r="59" fill="url(#design-gold)"/></g>
<mask id="design-mask" style="mask-type:luminance" maskUnits="userSpaceOnUse" x="12" y="6" width="119" height="119"><circle cx="71" cy="65" r="59" fill="white"/></mask>
<g mask="url(#design-mask)" style="mix-blend-mode:multiply" opacity=".2"><rect x="82" y="78" width="29" height="103" rx="14" transform="rotate(45 82 78)" stroke="#EBB570" stroke-width="5.9"/></g>
<defs><filter id="design-shadow" x="0" y="0" width="142" height="142" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">
<feFlood flood-opacity="0" result="BackgroundImageFix"/>
<feColorMatrix in="SourceAlpha" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 127 0" result="hardAlpha"/>
<feOffset dy="5.90937"/><feGaussianBlur stdDeviation="5.90937"/>
<feComposite in2="hardAlpha" operator="arithmetic" k2="-1" k3="1"/>
<feBlend mode="normal" in="SourceGraphic" in2="BackgroundImageFix" result="shape"/>
</filter><linearGradient id="design-gold" x1="12" y1="6" x2="12" y2="124" gradientUnits="userSpaceOnUse"><stop stop-color="#F9C685"/><stop offset="1" stop-color="#DB963B"/></linearGradient></defs></svg>`;

const complexFilters = Array.from({ length: 7 }, (_, f) => {
  const std = (f + 1) * 0.8;
  return `<filter id="cf-${f}" x="-20%" y="-20%" width="140%" height="140%" color-interpolation-filters="sRGB">` +
    `<feFlood flood-color="#1186ce" flood-opacity="0.1" result="bg${f}"/>` +
    `<feColorMatrix in="SourceAlpha" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0.8 0" result="a${f}"/>` +
    `<feOffset dx="${f}" dy="${f + 1}" in="a${f}" result="o${f}"/>` +
    `<feGaussianBlur stdDeviation="${std}" in="o${f}" result="b${f}"/>` +
    `<feComposite in="b${f}" in2="SourceAlpha" operator="arithmetic" k2="-1" k3="1" result="c${f}"/>` +
    `<feBlend mode="multiply" in="SourceGraphic" in2="c${f}" result="m${f}"/>` +
    `<feDropShadow dx="1" dy="2" stdDeviation="1.5" flood-color="#000" flood-opacity="0.2"/>` +
    `${f === 6 ? '<feMerge><feMergeNode in="bg6"/></feMerge>' : ""}` +
    `</filter>`;
}).join("");
const complexShapes = Array.from({ length: 55 }, (_, i) => {
  const x = (i % 11) * 10 + 9;
  const y = Math.floor(i / 11) * 20 + 18;
  const f = i % 7;
  const g = i % 2 === 0 ? "cg-a" : "cg-b";
  return `<circle cx="${x}" cy="${y}" r="6" fill="url(#${g})" filter="url(#cf-${f})" style="mix-blend-mode:multiply"/>`;
}).join("");
const complexRegressionSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128" aria-labelledby="cr-title"><title id="cr-title">Synthetic 135-element filter regression</title><defs>${complexFilters}<linearGradient id="cg-a" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f9c685"/><stop offset="1" stop-color="#db963b"/></linearGradient><radialGradient id="cg-b" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="#1186ce"/><stop offset="1" stop-color="#0a4d78"/></radialGradient><mask id="cm-1" style="mask-type:luminance"><rect x="4" y="4" width="120" height="120" rx="16" fill="white"/></mask></defs><g mask="url(#cm-1)">${complexShapes}</g></svg>`;

const animatedStandaloneSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40"><circle cx="20" cy="20" r="14" fill="none" stroke="#1186ce" stroke-width="4"><animate attributeName="opacity" values="1;0.3;1" dur="1200ms" repeatCount="indefinite"/></circle></svg>`;

// Every color rendered here is listed in scripts/e2e/scenarios/color-palette.mjs.
const colorPalettePage = `<!doctype html><html lang="en" data-theme="light"><meta charset="utf-8"><title>Synthetic color palette</title>
<style>
:root{--brand:#1186ce;--unused:#ff69b4;--channels:210 40% 98%;--surface:#fdfdfd;--ink:#18181b}
[data-theme=dark]{--surface:#101014;--ink:#f4f4f5}
@media (prefers-color-scheme:dark){#scheme{background:#2b2b55}}
body{margin:12px;background:var(--surface);color:var(--ink);font:14px system-ui}
.never-matched{color:#123456}
iframe{border:0}
#hidden{display:none;background:#abcdef;color:#abcdef}
@layer utilities{.brand{background:var(--brand)}}
#hsl{background:hsl(203 85% 44%)}
#gradient{height:20px;background-image:linear-gradient(90deg,var(--brand),rgb(255 205 73 / 50%),transparent)}
#conic{height:20px;background-image:conic-gradient(#7a1fa2,#00695c)}
#radial{height:20px;background-image:radial-gradient(circle,#7a1fa2,#ad1457)}
#wide{height:20px;background:color(display-p3 1 0 0)}
#oklch{height:20px;background:oklch(70% 0.3 150)}
#box{border:2px solid #5d4037;outline:1px solid #455a64;box-shadow:0 1px 3px rgb(0 0 0 / 12%),inset 0 0 0 1px #c0ca33}
#shadow-text{text-shadow:1px 1px 2px #e65100;text-decoration:underline #283593}
#pseudo::before{content:"generated";color:#33691e}
#pseudo::after{content:"";display:block;height:4px;background:#004d40}
</style>
<h1>Synthetic color palette</h1>
<div class="brand">CSS variable</div><div class="brand">CSS variable</div><div id="hsl">Nearly equivalent HSL</div>
<div id="gradient"></div><div id="conic"></div><div id="radial"></div><div id="wide"></div><div id="oklch"></div>
<div id="box">Box</div><p id="shadow-text">Effects</p><p id="pseudo"></p><div id="scheme">Scheme</div>
<div id="hidden">Hidden</div>
<svg width="40" height="20" viewBox="0 0 40 20"><defs><linearGradient id="paint"><stop stop-color="#bf360c"/><stop offset="1" stop-color="#1b5e20"/></linearGradient><path id="definition" fill="#fedcba" d="M0 0h1v1z"/></defs>
<rect width="10" height="10" fill="#0d47a1" stroke="#880e4f"/><circle cx="20" cy="8" r="5" fill="url(#paint)"/></svg>
<div id="host"></div><iframe src="/color-palette-frame.html" width="120" height="40"></iframe>
<main id="dynamic"></main>
<script>
document.getElementById("host").attachShadow({mode:"open"}).innerHTML='<style>p{color:#006064}</style><p>Shadow</p>';
</script></html>`;

const largeColorPalettePage = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Synthetic large palette</title>
<style>:root{--row:#1186ce}body{font:12px system-ui;color:#222222}.row{display:flex;gap:4px;border-bottom:1px solid #e5e5e5}.tag{background:var(--row);color:#ffffff}
${Array.from({ length: 120 }, (_, index) => `.c${index}{color:hsl(${index * 3} 70% 35%)}`).join("")}</style>
<main id="rows"></main><script>
const rows=document.getElementById("rows");
rows.innerHTML=Array.from({length:2500},(_,i)=>'<div class="row"><span class="c'+i%120+'">Row '+i+'</span><b class="tag">Tag</b><i></i></div>').join("");
</script></html>`;

export function startFixtureServers(options = {}) {
  const primaryPort = options.primaryPort ?? 4178;
  const secondaryPort = options.secondaryPort ?? 4179;
  const assets = createFixtureAssets();
  const materials = createMaterialCardFixture();
  const pngB64 = assets.images["fixture.png"][1].toString("base64");
  const gifB64 = assets.images["fixture.gif"][1].toString("base64");
  const embeddedRasterSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48"><rect width="48" height="48" rx="8" fill="#171717"/><image href="data:image/png;base64,${pngB64}" x="8" y="8" width="32" height="32"/></svg>`;

  let changingCounter = 0;

  const mainPage = `<!doctype html><html lang="en"><meta charset="utf-8">
<title>FrilLens synthetic fixture</title>
<style>
:root{--accent:#1186ce}body{font:16px system-ui;padding:20px}
img,svg,video{width:48px;height:32px;object-fit:contain}
@keyframes pulse-box{0%{opacity:0.6;transform:scale(0.95)}100%{opacity:1;transform:scale(1)}}
#sample{display:flex;gap:8px;align-items:center;padding:12px;color:white;aspect-ratio:4/1;object-fit:contain;
background:linear-gradient(135deg,var(--accent),#171717);border-radius:8px;transform-origin:center;
transition:transform 250ms cubic-bezier(0.2,0.8,0.2,1)}
#pulse{width:48px;height:24px;background:var(--accent);animation:pulse-box 1200ms ease-in-out infinite alternate}
#waapi{width:48px;height:24px;background:#ffcd49}
#background{width:100px;height:48px;background-image:url('/fixture.webp'),url('/fixture.png')}
#background::before{content:"";display:block;width:24px;height:24px;background-image:url('/fixture.gif')}
#grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.progress-fixture{width:56px;height:56px;color:#1186ce}
.progress-fixture .progress-ring{stroke:currentColor;stroke-width:4;stroke-linecap:round;animation:fril-pulse 1200ms linear infinite}
@keyframes fril-pulse{0%,100%{opacity:1}50%{opacity:.4}}
</style><h1>Synthetic FrilLens fixture</h1>
<nav><a href="/network.html">Network</a> · <a href="/dom-coverage.html">DOM/CSS</a> · <a href="/graphics.html">Graphics/3D</a> · <a href="/motion-element.html">Motion/Element</a></nav>
<div id="grid"><img src="/fixture.png"><img src="/fixture.png">
<img src="/rgb.png"><img src="/indexed.png"><img src="/interlaced.png"><img src="/animated.apng">
<img src="/fixture.jpg"><img src="/exif-rotated.jpg"><img src="/large-exif.jpg"><img src="/fixture.avif"><img src="/fixture.gif">
<img src="/fixture.webp"><img src="/animated.webp"><img src="/animated.avif"><img src="/fixture.bmp"><img src="/fixture.ico">
<img src="/fixture.svg"><img srcset="/fixture.png 1x, /fixture.webp 2x" src="/fixture.png">
<img src="/fixture.png?sample=1"><video poster="/fixture.webp"></video>
<div id="background"></div>
<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#ffcd49"/></svg>
<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0"><defs>
<g id="arrow-drop-down"><path d="M12,15.7L5.6,9.4l0.7-0.7l5.6,5.6l5.6-5.6l0.7,0.7L12,15.7z"/></g>
<symbol id="sprite-check" viewBox="0 0 24 24"><path d="M4 12L9 17L20 6" fill="none" stroke="currentColor" stroke-width="2"/></symbol>
<g id="sprite-cycle"><use href="#sprite-cycle"/></g>
</defs></svg>
<svg viewBox="0 0 24 24" style="color:#1186ce"><use href="#sprite-check" width="24" height="24"/></svg>
<svg width="24" height="24" style="color:#ffcd49"><path fill="currentColor" d="M2 2h20v20H2z"/></svg>
<svg viewBox="0 0 24 24"><use href="#missing-sprite"/></svg>
${designSvg}
<img src="/wood.svg?fixture=1" alt="Synthetic design SVG">
<img src="/frillens-regression-128.svg" alt="Synthetic 135-element regression SVG">
<img src="/embedded-raster.svg" alt="SVG with embedded raster image">
<img src="/animated-standalone.svg" alt="Animated standalone SVG">
<svg class="progress-fixture" viewBox="0 0 56 56"><path class="progress-ring" fill="none" d="M28 8 A20 20 0 1 0 28.01 8"/></svg>
<img src="data:image/gif;base64,${gifB64}">
<img src="data:image/svg+xml,${encodeURIComponent(svg)}">
<img src="/missing.png"><img src="/unsupported.svg">
</div>
<div id="pulse"></div><div id="waapi"></div>
<canvas id="gl-canvas" width="120" height="80"></canvas>
<button id="sample">Inspect this button</button>
<input type="text" value="SYNTHETIC_PRIVATE_INPUT" aria-label="Synthetic excluded input">
<button id="add">Add dynamic images</button><button id="revoke">Revoke Blob</button>
<button id="models">Load model, texture & shader metadata</button>
<button id="draw">Render WebGL frame</button>
<script id="inline-vert" type="x-shader/x-vertex">${vertShader}</script>
<script id="inline-frag" type="x-shader/x-fragment">${fragShader}</script>
<script>
let blobUrl;
const gifBytes = Uint8Array.from(atob("${gifB64}"), c => c.charCodeAt(0));
function addImage(src) {
  const img = document.createElement("img"); img.src = src;
  document.querySelector("#grid").append(img);
}
blobUrl = URL.createObjectURL(new Blob([gifBytes], {type:"image/gif"}));
addImage(blobUrl);
document.querySelector("#waapi").animate([{opacity:0.4},{opacity:1}],{duration:900,iterations:Infinity});
document.querySelector("#revoke").onclick = () => URL.revokeObjectURL(blobUrl);
document.querySelector("#add").onclick = () => addImage("/fixture.svg?dynamic=1");
document.querySelector("#models").onclick = () => {
  Promise.all([
    fetch("/fixture.gltf"),
    fetch("/fixture.bin"),
    fetch("/textures/albedo.png"),
    fetch("/fixture.glb"),
    fetch("/fixture.ktx2"),
    fetch("/fixture.hdr"),
    fetch("/fixture.ttf"),
    fetch("/fixture.woff"),
    fetch("/fixture.woff2"),
    fetch("/fixture.vert"),
    fetch("/fixture.frag"),
    fetch("/fixture.wgsl"),
  ]).then(r=>Promise.all(r.map(x=>x.arrayBuffer())));
};
window.__renderWebGL1Fixture = () => {
  const canvas = document.querySelector("#gl-canvas");
  const gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
  if (!gl) return { ok: false, reason: "no_webgl" };
  const compile = (type, src) => {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) || "compile");
    return sh;
  };
  const vs = compile(gl.VERTEX_SHADER, ${JSON.stringify(vertShader)});
  const fs = compile(gl.FRAGMENT_SHADER, ${JSON.stringify(fragShader)});
  const prog = gl.createProgram();
  gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) || "link");
  gl.useProgram(prog);
  gl.viewport(0, 0, canvas.width, canvas.height);
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0.8, -0.8, -0.8, 0.8, -0.8]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, "a_pos");
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  gl.uniform2f(gl.getUniformLocation(prog, "u_scale"), 1.0, 1.0);
  gl.uniform4f(gl.getUniformLocation(prog, "u_color"), 1.0, 0.8, 0.28, 1.0);
  gl.clearColor(0.07, 0.52, 0.81, 1.0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const px = new Uint8Array(4);
  gl.readPixels(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  return { ok: gl.getError() === gl.NO_ERROR, centerPixel: Array.from(px), drawCalls: 1 };
};
document.querySelector("#draw").onclick = window.__renderWebGL1Fixture;
</script></html>`;

  const networkPage = `<!doctype html><html lang="en"><meta charset="utf-8">
<title>FrilLens network edge cases</title>
<img src="/wrong-mime.bin">
<img src="/extensionless-png">
<img src="/extensionless-svg">
<img src="/cached.png">
<img src="/redirect.png">
<img src="/cdn-redirect.png">
<img src="/recovered-effects.svg">
<img src="/slow.png">
<img src="/empty-body.png">
<img src="/changing.png?req=1">
<img src="/changing.png?req=2">
<img src="/auth-required.png">
<img src="/malformed.png">
<img src="/truncated.png">
<img src="/bomb.png">
<img src="/html-as-png.png">
<img src="http://127.0.0.1:${secondaryPort}/cors-ok.png" crossorigin="anonymous">
<img src="http://127.0.0.1:${secondaryPort}/cors-denied.png">
<img src="http://127.0.0.1:${secondaryPort}/foreign-extensionless?variant=one">
<img src="http://127.0.0.1:${secondaryPort}/foreign-extensionless?variant=two">
<img loading="lazy" style="display:block;margin-top:20000px;width:12px;height:8px"
     src="http://127.0.0.1:${secondaryPort}/download-only.png">
<script>
fetch("/partial.png", { headers: { Range: "bytes=0-15" } }).catch(() => {});
</script></html>`;

  const wave = Buffer.alloc(44 + 8000, 128);
  wave.write("RIFF", 0);
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write("WAVEfmt ", 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(8000, 24);
  wave.writeUInt32LE(8000, 28);
  wave.writeUInt16LE(1, 32);
  wave.writeUInt16LE(8, 34);
  wave.write("data", 36);
  wave.writeUInt32LE(wave.length - 44, 40);
  const embeddedGltf = JSON.parse(assets.models["fixture.gltf"][1].toString());
  embeddedGltf.buffers[0].uri = `data:application/octet-stream;base64,${assets.models["fixture.bin"][1].toString("base64")}`;
  embeddedGltf.images[0].uri = `data:image/png;base64,${assets.models["textures/albedo.png"][1].toString("base64")}`;
  assets.models["embedded-fixture.gltf"] = ["model/gltf+json", Buffer.from(JSON.stringify(embeddedGltf))];

  const localImages = {
    ...Object.fromEntries(["fixture.png", "fixture.jpg", "fixture.gif", "fixture.webp"]
      .map((name) => [name, assets.images[name]])),
    "fixture.svg": ["image/svg+xml", Buffer.from(svg)],
  };
  const localModels = Object.fromEntries(["fixture.glb", "embedded-fixture.gltf"]
    .map((name) => [name, assets.models[name]]));
  const localAssetPage = `<!doctype html><meta charset="utf-8">
<title>FrilLens local assets</title>
${Object.entries(localImages).map(([name, [mime, bytes]]) => name.endsWith(".svg")
    ? `<div style='width:24px;height:24px;background-image:url("data:${mime},${encodeURIComponent(svg)}")'></div>`
    : `<img src="data:${mime};base64,${bytes.toString("base64")}">`).join("")}
<script>
const attach = (tag, url) => {
  const element = document.createElement(tag);
  element.setAttribute("src", url);
  document.body.append(element);
  return element;
};
const blob = (mime, encoded) => URL.createObjectURL(new Blob([
  Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0))
], { type: mime }));
${Object.values({...localImages, ...localModels}).map(([mime, bytes]) =>
    `attach("${mime.startsWith("model/") ? "model-viewer" : "img"}", blob(${JSON.stringify(mime)}, "${bytes.toString("base64")}"));`).join("\n")}
const revoked = blob("image/png", "${localImages["fixture.png"][1].toString("base64")}");
attach("img", revoked);
URL.revokeObjectURL(revoked);
attach("model-viewer", blob("model/gltf-binary", "${localModels["embedded-fixture.gltf"][1].toString("base64")}"));
attach("model-viewer", "blob:http://127.0.0.1:${secondaryPort}/12345678-1234-1234-1234-123456789abc");
const stale = attach("model-viewer", blob("model/gltf-binary", "${localModels["fixture.glb"][1].toString("base64")}"));
window.staleModelUrl = stale.getAttribute("src");
window.removeLocalModelReference = () => stale.remove();
</script>`;
  const mediaFiles = {
    "/fixture.wav": ["audio/wav", wave],
    "/fixture.mp4": ["video/mp4", readFileSync(new URL("./fixtures/fixture.mp4", import.meta.url))],
    "/fixture.webm": ["video/webm", readFileSync(new URL("./fixtures/fixture.webm", import.meta.url))],
  };
  const mediaPage = `<!doctype html><html lang="en"><meta charset="utf-8">
<title>FrilLens media fixture</title>
<video id="mp4" preload="metadata" poster="/fixture.png"><source src="/fixture.mp4" type="video/mp4"></video>
<video id="webm" preload="metadata" src="/fixture.webm"></video>
<audio preload="metadata" src="/fixture.wav"></audio>
<video id="manifest" preload="none" src="/stream.m3u8"></video>
<video id="media-source" preload="none"></video>
<video id="video-blob" preload="metadata"></video>
<script>
if (typeof MediaSource !== "undefined") {
  document.querySelector("#media-source").src = URL.createObjectURL(new MediaSource());
}
fetch("/fixture.webm").then(res => res.blob()).then(blob => {
  document.querySelector("#video-blob").src = URL.createObjectURL(blob);
});
</script></html>`;
  const domCoveragePage = `<!doctype html><html lang="en"><meta charset="utf-8">
<title>FrilLens DOM/CSS coverage</title>
<style>
.imgset { width: 48px; height: 32px; background-image: image-set(url("/fixture.png") 1x, url("/rgb.png") 2x); }
.borderimg { width: 48px; height: 32px; border: 8px solid transparent; border-image-source: url("/indexed.png"); }
li.marker::marker { content: url("/fixture.gif"); }
</style>
<picture>
  <source srcset="/interlaced.png 2x, /fixture.png 1x" type="image/png">
  <img src="/fixture.png" alt="picture fallback">
</picture>
<div class="imgset"></div>
<div class="borderimg"></div>
<ul><li class="marker">Marker item</li></ul>
<img src="/fixture.webp" loading="lazy" alt="lazy">
<div id="open-shadow"></div>
<div id="closed-shadow"></div>
<iframe src="/frame-same.html" width="120" height="60"></iframe>
<iframe src="http://127.0.0.1:${secondaryPort}/frame-cross.html" width="120" height="60"></iframe>
<script>
const openHost = document.querySelector("#open-shadow");
const openRoot = openHost.attachShadow({ mode: "open" });
openRoot.innerHTML = '<img src="/rgb.png" alt="open shadow">';
const closedHost = document.querySelector("#closed-shadow");
const closedRoot = closedHost.attachShadow({ mode: "closed" });
closedRoot.innerHTML = '<img src="/indexed.png" alt="closed shadow">';
</script></html>`;

  const graphicsPage = `<!doctype html><html lang="en"><meta charset="utf-8">
<title>FrilLens WebGL1/WebGL2/WebGPU & 3D fixture</title>
<canvas id="gl1-canvas" width="96" height="64"></canvas>
<canvas id="gl2-canvas" width="96" height="64"></canvas>
<canvas id="webgpu-canvas" width="96" height="64"></canvas>
<script>
window.__runGraphicsChecks = async () => {
  const out = { webgl1: null, webgl2: null, webgpu: null };
  // WebGL 1
  const c1 = document.querySelector("#gl1-canvas");
  const gl1 = c1.getContext("webgl");
  if (gl1) {
    const compile = (t, s) => {
      const sh = gl1.createShader(t);
      gl1.shaderSource(sh, s);
      gl1.compileShader(sh);
      if (!gl1.getShaderParameter(sh, gl1.COMPILE_STATUS)) throw new Error("gl1 compile");
      return sh;
    };
    const p1 = gl1.createProgram();
    gl1.attachShader(p1, compile(gl1.VERTEX_SHADER, ${JSON.stringify(vertShader)}));
    gl1.attachShader(p1, compile(gl1.FRAGMENT_SHADER, ${JSON.stringify(fragShader)}));
    gl1.linkProgram(p1);
    if (!gl1.getProgramParameter(p1, gl1.LINK_STATUS)) throw new Error("gl1 link");
    gl1.useProgram(p1);
    gl1.viewport(0, 0, c1.width, c1.height);
    const b1 = gl1.createBuffer();
    gl1.bindBuffer(gl1.ARRAY_BUFFER, b1);
    gl1.bufferData(gl1.ARRAY_BUFFER, new Float32Array([0,0.8,-0.8,-0.8,0.8,-0.8]), gl1.STATIC_DRAW);
    const loc = gl1.getAttribLocation(p1, "a_pos");
    gl1.enableVertexAttribArray(loc);
    gl1.vertexAttribPointer(loc, 2, gl1.FLOAT, false, 0, 0);
    gl1.uniform2f(gl1.getUniformLocation(p1, "u_scale"), 1, 1);
    gl1.uniform4f(gl1.getUniformLocation(p1, "u_color"), 1, 0.8, 0.28, 1);
    gl1.clearColor(0.07, 0.52, 0.81, 1);
    gl1.clear(gl1.COLOR_BUFFER_BIT);
    gl1.drawArrays(gl1.TRIANGLES, 0, 3);
    const px = new Uint8Array(4);
    gl1.readPixels(48, 32, 1, 1, gl1.RGBA, gl1.UNSIGNED_BYTE, px);
    out.webgl1 = { ok: gl1.getError() === 0, center: Array.from(px), draws: 1 };
  }
  // WebGL 2
  const c2 = document.querySelector("#gl2-canvas");
  const gl2 = c2.getContext("webgl2");
  if (gl2) {
    const compile = (t, s) => {
      const sh = gl2.createShader(t);
      gl2.shaderSource(sh, s);
      gl2.compileShader(sh);
      if (!gl2.getShaderParameter(sh, gl2.COMPILE_STATUS)) throw new Error("gl2 compile");
      return sh;
    };
    const p2 = gl2.createProgram();
    gl2.attachShader(p2, compile(gl2.VERTEX_SHADER, ${JSON.stringify(gl2VertShader)}));
    gl2.attachShader(p2, compile(gl2.FRAGMENT_SHADER, ${JSON.stringify(gl2FragShader)}));
    gl2.linkProgram(p2);
    if (!gl2.getProgramParameter(p2, gl2.LINK_STATUS)) throw new Error("gl2 link");
    gl2.useProgram(p2);
    gl2.viewport(0, 0, c2.width, c2.height);
    const b2 = gl2.createBuffer();
    gl2.bindBuffer(gl2.ARRAY_BUFFER, b2);
    gl2.bufferData(gl2.ARRAY_BUFFER, new Float32Array([0,0.8,-0.8,-0.8,0.8,-0.8]), gl2.STATIC_DRAW);
    gl2.enableVertexAttribArray(0);
    gl2.vertexAttribPointer(0, 2, gl2.FLOAT, false, 0, 0);
    gl2.uniform2f(gl2.getUniformLocation(p2, "u_scale"), 1, 1);
    gl2.uniform4f(gl2.getUniformLocation(p2, "u_color"), 0.07, 0.52, 0.81, 1);
    gl2.clearColor(0.1, 0.1, 0.1, 1);
    gl2.clear(gl2.COLOR_BUFFER_BIT);
    gl2.drawArraysInstanced(gl2.TRIANGLES, 0, 3, 2);
    const px = new Uint8Array(4);
    gl2.readPixels(48, 32, 1, 1, gl2.RGBA, gl2.UNSIGNED_BYTE, px);
    out.webgl2 = { ok: gl2.getError() === 0, center: Array.from(px), draws: 1 };
  }
  // WebGPU
  if (!navigator.gpu) {
    out.webgpu = { supported: false, reason: "navigator_gpu_unavailable" };
  } else {
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter) {
        out.webgpu = { supported: false, reason: "no_adapter" };
      } else {
        const device = await adapter.requestDevice();
        const mod = device.createShaderModule({ code: ${JSON.stringify(wgslShader)} });
        out.webgpu = { supported: true, hasShaderModule: Boolean(mod) };
      }
    } catch (e) {
      out.webgpu = { supported: false, reason: String(e) };
    }
  }
  return out;
};
</script></html>`;

  const motionElementPage = `<!doctype html><html lang="en"><meta charset="utf-8">
<title>FrilLens motion and element fixture</title>
<style>
@layer base, theme;
@layer base {
  .box { opacity: 0.4; color: #171717; }
}
@layer theme {
  .box { opacity: 0.9 !important; color: #1186ce; display: flex; aspect-ratio: 2 / 1; filter: blur(1px); mix-blend-mode: multiply; transform-origin: 25% 75%; }
}
.box::before { content: "icon"; display: inline-block; width: 12px; height: 12px; }
@keyframes multi-offset {
  0%, 100% { opacity: 1; animation-timing-function: ease-in; }
  50.5% { opacity: 0.35; animation-timing-function: cubic-bezier(0.2, 0.8, 0.2, 1); }
}
.anim-box { width: 40px; height: 40px; background: #1186ce; animation: multi-offset 1000ms linear 100ms infinite alternate both; }
</style>
<div class="box" id="layered-box">Sample</div>
<div class="anim-box" id="multi-anim"></div></html>`;

  const compressedFixtures = createCompressedFixtures();
  Object.assign(assets.models, compressedFixtures);
  const manifest = {
    primaryOrigin: `http://127.0.0.1:${primaryPort}`,
    secondaryOrigin: `http://127.0.0.1:${secondaryPort}`,
    hashes: Object.fromEntries([
      ...Object.entries(assets.images).map(([k, [, buf]]) => [k, sha256(buf)]),
      ...Object.entries(assets.models).map(([k, [, buf]]) => [k, sha256(buf)]),
      ...Object.entries(localImages).map(([k, [, buf]]) => [k, sha256(buf)]),
    ]),
    expected: {
      positiveImages: Object.keys(assets.images),
      negativeImages: Object.keys(assets.negatives),
      validModels: ["fixture.gltf", "fixture.glb"],
      validTextures: ["fixture.ktx2", "fixture.hdr"],
      headerOnlyOrInvalidTextures: ["header-only.ktx2", "truncated.hdr"],
    },
  };

  const sequences = createSequenceFixture();
  const archiveFrames = createSequenceArchiveFixture();
  const advancedRequests = {};
  let largeQuickGlb;
  let sixMibGlb;
  let twentyMibRangeGlb;
  const rangeTransferBytes = {};
  const mainServer = createServer((request, response) => {
    const reqUrl = new URL(request.url || "/", `http://127.0.0.1:${primaryPort}`);
    const path = reqUrl.pathname;
    if (path === "/sequence-file.html") {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(`<!doctype html><title>Sequence file destination</title>
${Object.keys(archiveFrames).map((name) => `<img src="/${name}" alt="">`).join("")}`);
      return;
    }
    if (path === "/material-card.html") {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(`<!doctype html><title>Painted metal material</title>
<section><h1>Painted metal material</h1>
<img src="/material-card/paint_albedo.png" alt="Albedo">
<img src="/material-card/paint_normalgl.png" alt="Normal Map">
<img src="/material-card/paint_roughness.png" alt="Roughness">
</section>`);
      return;
    }
    if (Object.hasOwn(materials, path.slice(1))) {
      const [mime, bytes] = materials[path.slice(1)];
      response.writeHead(200, { "Content-Type": mime, "Content-Length": bytes.length });
      response.end(bytes);
      return;
    }
    if (path === "/advanced-empty.html") {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end("<!doctype html><title>Empty sequence fixture</title>");
      return;
    }
    if (path === "/compressed.html") {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(`<!doctype html><title>Compressed geometry and textures</title><body>
<div><template shadowrootmode="open"><model-viewer src="/fixture.glb" environment-image="/fixture.hdr"></model-viewer></template></div><script>
Promise.all(${JSON.stringify(Object.keys(compressedFixtures))}.map(async (name) => {
  await (await fetch("/" + name)).arrayBuffer();
})).then(() => { document.body.dataset.compressedReady = "true"; });
</script>`);
      return;
    }
    if (path === "/svg-motion-preview.html") {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(`<!doctype html><title>SVG motion preview</title>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="-2 -3 30 30" width="30" height="30"><path fill="none" stroke="#7fcfff" d="M1.73,12.91 8.1,19.28 22.79,4.59" stroke-width="2" stroke-dasharray="29.7833px" stroke-dashoffset="29.7833px"/></svg>
<svg fill="white" viewBox="0 0 12 20" xmlns="http://www.w3.org/2000/svg" class="size-5 cursor-pointer none md:block opacity-0 group-hover/container:opacity-100" opacity="0" display="block" font-size="16px" width="12" height="20"><path fill-rule="evenodd" clip-rule="evenodd" d="M3.00439 0C3.09224 0 3.18009 0.0390432 3.26794 0.117131L11.8946 9.69253C11.9649 9.77713 12 9.87799 12 9.99512C12 10.1122 11.9649 10.2131 11.8946 10.2977L3.26794 19.8731C3.19766 19.9577 3.10835 20 3 20C2.89165 20 2.80234 19.9577 2.73206 19.8731L0.105418 16.9546C0.0351392 16.8765 0 16.7773 0 16.6569C0 16.5365 0.0351392 16.4373 0.105418 16.3592L5.83309 9.99512L0.105418 3.63104C0.0351392 3.55295 0 3.45372 0 3.33333C0 3.21295 0.0351392 3.11371 0.105418 3.03563L2.73206 0.117131C2.81991 0.0390432 2.91069 0 3.00439 0Z" fill="rgb(255, 255, 255)" font-size="16px"/></svg>
<svg stroke="rgb(215, 215, 215)" fill="rgb(215, 215, 215)" stroke-width="0" viewBox="0 0 24 24" height="24" width="24" xmlns="http://www.w3.org/2000/svg" color="rgb(215, 215, 215)" visibility="hidden" display="block" font-size="13.6px" font-weight="700"><path fill="none" d="M0 0h24v24H0z" stroke="rgb(215, 215, 215)" stroke-width="0px" visibility="hidden" font-size="13.6px" font-weight="700"/><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z" fill="rgb(215, 215, 215)" stroke="rgb(215, 215, 215)" stroke-width="0px" visibility="hidden" font-size="13.6px" font-weight="700"/></svg>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="-2 -3 30 30" width="30" height="30" visibility="hidden"><g visibility="hidden"><path visibility="hidden" fill="none" stroke="#7fcfff" d="M1.73,12.91 8.1,19.28 22.79,4.59" stroke-width="2" stroke-dasharray="29.7833px" stroke-dashoffset="29.7833px"/></g></svg>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><rect x="0" y="0" width="24" height="12" fill="rgb(0, 200, 83)"/><rect x="0" y="12" width="24" height="12" fill="rgb(255, 23, 68)" opacity="0"/></svg>`);
      return;
    }
    if (/^\/badge-img\/[a-z0-9-]+\.png$/.test(path)) {
      const [mime, bytes] = assets.images["fixture.png"];
      response.writeHead(200, { "Content-Type": mime, "Content-Length": bytes.length });
      response.end(bytes);
      return;
    }
    if (/^\/badge-missing\/[a-z0-9-]+\.png$/.test(path)) {
      response.writeHead(404);
      response.end();
      return;
    }
    const colorPages = {
      "/color-palette.html": colorPalettePage,
      "/color-palette-large.html": largeColorPalettePage,
      "/color-palette-frame.html": '<!doctype html><style>body{margin:0;background:#fff8e1;color:#4e342e}</style><p>Frame</p>',
    };
    if (Object.hasOwn(colorPages, path)) {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(colorPages[path]);
      return;
    }
    if (path === "/badge-count.html") {
      const validImgs = Array.from({ length: 105 }, (_, i) => `<img src="/badge-img/${i + 1}.png" width="16" height="16" alt="">`).join("");
      const missingImgs = Array.from({ length: 3 }, (_, i) => `<img src="/badge-missing/${i + 1}.png" width="16" height="16" alt="">`).join("");
      const duplicateImgs = Array.from({ length: 4 }, (_, i) => `<img src="/badge-img/${i + 1}.png" width="16" height="16" alt="">`).join("");
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(`<!doctype html><title>Toolbar badge count</title>
<button id="add-badge-assets">Add badge assets</button>
<div id="badge-grid">${validImgs}${missingImgs}${duplicateImgs}</div>
<script>
document.querySelector("#add-badge-assets").onclick = () => {
  for (let i = 106; i <= 108; i++) {
    const img = new Image();
    img.src = "/badge-img/" + i + ".png";
    document.querySelector("#badge-grid").append(img);
  }
};
</script>`);
      return;
    }
    if (path === "/badge-1024.html") {
      const imgs = Array.from(
        { length: 1024 },
        (_, i) => `<img loading="lazy" src="/badge-img/d-${i + 1}.png" width="16" height="16" alt="">`,
      ).join("");
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(`<!doctype html><title>Toolbar badge 1024</title><div style="margin-top:4000px" id="badge-1024">${imgs}</div>`);
      return;
    }
    if (path === "/badge-empty.html") {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end("<!doctype html><title>Toolbar badge empty</title><p>No assets on this page.</p>");
      return;
    }
    if (path === "/advanced.html") {
      const frames = Object.keys(sequences);
      const first = frames.filter((name) => !name.includes("_340_0"));
      const late = frames.find((name) => name.includes("_340_0"));
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(`<!doctype html><title>Advanced thumbnails and sequences</title>
<button id="add-frame">Observe last frame</button>
<div id="frames">${first.map((name) => `<img src="/${name}" alt="">`).join("")}</div>
<script>
document.querySelector("#add-frame").onclick = () => {
  const image = new Image();
  image.src = "/${late}";
  document.querySelector("#frames").append(image);
};
Promise.all(["fixture.glb", "embedded-fixture.gltf", "fixture.gltf", "fixture.ktx2",
  "compressed.ktx2", "fixture.hdr", "fixture.woff2",
  ...${JSON.stringify(reqUrl.searchParams.has("defer-large") ? [] : ["large-quick.glb"])},
  "six-mib.glb", "twenty-mib-range.glb"].map(async (name) => {
    const response = await fetch("/" + name + "?advanced");
    await response.arrayBuffer();
})).then(() => { document.body.dataset.advancedReady = "true"; });
</script>`);
      return;
    }
    if (path === "/advanced-requests.json") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ ...advancedRequests, rangeTransferBytes }));
      return;
    }
    if (reqUrl.search === "?advanced") advancedRequests[path] = (advancedRequests[path] ?? 0) + 1;
    const sequence = sequences[path.slice(1)] ?? archiveFrames[path.slice(1)];
    if (sequence) {
      const [mime, bytes] = sequence;
      response.writeHead(200, { "Content-Type": mime, "Content-Length": bytes.length });
      response.end(bytes);
      return;
    }
    if (path === "/large-quick.glb") {
      largeQuickGlb ??= makeLargeFixtureGlb(assets.models["fixture.glb"][1], 24 * 1024 * 1024);
      response.writeHead(200, { "Content-Type": "model/gltf-binary", "Content-Length": largeQuickGlb.length });
      response.end(largeQuickGlb);
      return;
    }
    if (path === "/six-mib.glb") {
      sixMibGlb ??= makeLargeFixtureGlb(assets.models["fixture.glb"][1], 6 * 1024 * 1024);
      response.writeHead(200, { "Content-Type": "model/gltf-binary", "Content-Length": sixMibGlb.length });
      response.end(sixMibGlb);
      return;
    }
    if (path === "/twenty-mib-range.glb") {
      twentyMibRangeGlb ??= makeLargeFixtureGlb(assets.models["fixture.glb"][1], 20 * 1024 * 1024);
      const etag = '"frillens-twenty-mib-glb"';
      const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "");
      if (range) {
        if (request.headers["if-match"] && request.headers["if-match"] !== etag) {
          response.writeHead(412).end();
          return;
        }
        const start = Number(range[1]);
        const end = Number(range[2]);
        const slice = twentyMibRangeGlb.subarray(start, end + 1);
        rangeTransferBytes[path] = (rangeTransferBytes[path] ?? 0) + slice.length;
        response.writeHead(206, {
          "Content-Type": "model/gltf-binary",
          ETag: etag,
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${start}-${end}/${twentyMibRangeGlb.length}`,
          "Content-Length": slice.length,
        });
        response.end(slice);
        return;
      }
      response.writeHead(200, {
        "Content-Type": "model/gltf-binary",
        ETag: etag,
        "Accept-Ranges": "bytes",
        "Content-Length": twentyMibRangeGlb.length,
      });
      response.end(twentyMibRangeGlb);
      return;
    }
    if (path === "/large-media.html") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(`<!doctype html><title>FrilLens large media fixture</title>
        <video controls preload="metadata" src="/50-mib.mp4"></video>
        <video controls preload="metadata" src="/100-mib.mp4"></video>`);
      return;
    }
    if (path === "/50-mib.mp4" || path === "/100-mib.mp4") {
      const sample = new URL(`../.output/processing-fixtures${path}`, import.meta.url);
      if (!existsSync(sample)) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": statSync(sample).size });
      if (request.method === "HEAD") response.end();
      else {
        const stream = createReadStream(sample);
        response.on("close", () => stream.destroy());
        stream.pipe(response);
      }
      return;
    }

    if (path === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      response.end(mainPage);
      return;
    }
    if (path === "/network.html") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      response.end(networkPage);
      return;
    }
    if (path === "/local-assets.html") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      response.end(localAssetPage);
      return;
    }
    if (path === "/dom-coverage.html") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      response.end(domCoveragePage);
      return;
    }
    if (path === "/frame-same.html") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end('<!doctype html><img src="/fixture.png" alt="same-origin iframe">');
      return;
    }
    if (path === "/graphics.html") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      response.end(graphicsPage);
      return;
    }
    if (path === "/motion-element.html") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      response.end(motionElementPage);
      return;
    }
    if (path === "/fixture-manifest.json") {
      const body = Buffer.from(JSON.stringify(manifest, null, 2));
      response.writeHead(200, { "Content-Type": "application/json", "Content-Length": body.length });
      response.end(body);
      return;
    }

    // Network behavior routes (#34)
    if (path === "/wrong-mime.bin") {
      const [, body] = assets.images["fixture.png"];
      response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": body.length });
      response.end(body);
      return;
    }
    if (path === "/extensionless-png") {
      const [, body] = assets.images["fixture.png"];
      response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": body.length });
      response.end(body);
      return;
    }
    if (path === "/extensionless-svg") {
      const body = Buffer.from(svg);
      response.writeHead(200, { "Content-Type": "text/plain", "Content-Length": body.length });
      response.end(body);
      return;
    }
    if (path === "/cached.png") {
      const etag = '"fril-cached-v1"';
      if (request.headers["if-none-match"] === etag) {
        response.writeHead(304, { ETag: etag, "Cache-Control": "public, max-age=3600" });
        response.end();
        return;
      }
      const [, body] = assets.images["fixture.png"];
      response.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Length": body.length,
        ETag: etag,
        "Cache-Control": "public, max-age=3600",
      });
      response.end(body);
      return;
    }
    if (path === "/partial.png") {
      const [, body] = assets.images["fixture.png"];
      const slice = body.subarray(0, 16);
      response.writeHead(206, {
        "Content-Type": "image/png",
        "Content-Length": slice.length,
        "Content-Range": `bytes 0-15/${body.length}`,
      });
      response.end(slice);
      return;
    }
    if (path === "/media.html") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(mediaPage);
      return;
    }
    if (Object.hasOwn(mediaFiles, path)) {
      const [mime, bytes] = mediaFiles[path];
      response.writeHead(200, { "Content-Type": mime, "Content-Length": bytes.length });
      response.end(bytes);
      return;
    }
    if (path === "/stream.m3u8") {
      response.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      response.end("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-ENDLIST\n");
      return;
    }
    if (path === "/cdn-redirect.png") {
      response.writeHead(302, { Location: `http://127.0.0.1:${secondaryPort}/cors-denied.png` });
      response.end();
      return;
    }
    if (path === "/recovered-effects.svg") {
      const recoverable = designSvg.replace("<g filter", '<script>/* fixture */</script><g onclick="void 0" filter');
      response.writeHead(200, { "Content-Type": "image/svg+xml", "Content-Length": Buffer.byteLength(recoverable) });
      response.end(recoverable);
      return;
    }
    if (path === "/redirect.png") {
      response.writeHead(302, { Location: "/fixture.png" });
      response.end();
      return;
    }
    if (path === "/slow.png") {
      const [, body] = assets.images["fixture.png"];
      setTimeout(() => {
        response.writeHead(200, { "Content-Type": "image/png", "Content-Length": body.length });
        response.end(body);
      }, 250);
      return;
    }
    if (path === "/empty-body.png") {
      response.writeHead(200, { "Content-Type": "image/png", "Content-Length": 0 });
      response.end();
      return;
    }
    if (path === "/changing.png") {
      changingCounter += 1;
      const key = changingCounter % 2 === 1 ? "fixture.png" : "rgb.png";
      const [, body] = assets.images[key];
      response.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Length": body.length,
        "Cache-Control": "no-store",
      });
      response.end(body);
      return;
    }
    if (path === "/auth-required.png") {
      if (request.headers.authorization !== "Bearer synthetic-token") {
        response.writeHead(401, { "WWW-Authenticate": 'Bearer realm="fixture"' });
        response.end();
        return;
      }
      const [, body] = assets.images["fixture.png"];
      response.writeHead(200, { "Content-Type": "image/png", "Content-Length": body.length });
      response.end(body);
      return;
    }

    // Standard SVG, Shader, Model, Texture, and Raster routes
    let type;
    let body;
    const key = path.slice(1);
    if (path === "/fixture.svg") {
      type = "image/svg+xml";
      body = Buffer.from(svg);
    } else if (path === "/wood.svg") {
      type = "image/svg+xml";
      body = Buffer.from(designSvg);
    } else if (path === "/frillens-regression-128.svg") {
      type = "image/svg+xml";
      body = Buffer.from(complexRegressionSvg);
    } else if (path === "/embedded-raster.svg") {
      type = "image/svg+xml";
      body = Buffer.from(embeddedRasterSvg);
    } else if (path === "/animated-standalone.svg") {
      type = "image/svg+xml";
      body = Buffer.from(animatedStandaloneSvg);
    } else if (path === "/unsupported.svg") {
      type = "image/svg+xml";
      body = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject width="10" height="10"/></svg>',
      );
    } else if (path === "/fixture.vert") {
      type = "x-shader/x-vertex";
      body = Buffer.from(vertShader);
    } else if (path === "/fixture.frag") {
      type = "x-shader/x-fragment";
      body = Buffer.from(fragShader);
    } else if (path === "/fixture.wgsl") {
      type = "text/wgsl";
      body = Buffer.from(wgslShader);
    } else if (Object.hasOwn(assets.models, key)) {
      [type, body] = assets.models[key];
    } else if (Object.hasOwn(assets.images, key)) {
      [type, body] = assets.images[key];
    } else if (Object.hasOwn(assets.negatives, key)) {
      [type, body] = assets.negatives[key];
    } else {
      response.writeHead(404);
      response.end();
      return;
    }

    response.writeHead(200, {
      "Content-Type": type,
      "Content-Length": body.length,
      "Cache-Control": "no-store",
    });
    response.end(body);
  });

  const secondaryServer = createServer((request, response) => {
    const path = new URL(request.url || "/", `http://127.0.0.1:${secondaryPort}`).pathname;
    if (path === "/cdn-quantized.glb" || path === "/cdn-transmission.glb") {
      const [type, body] = assets.models[path.slice(1)];
      // Deliberately omit Timing-Allow-Origin: the body is CORS-readable,
      // but its size is not exposed through Resource Timing.
      response.writeHead(200, {
        "Content-Type": type,
        "Content-Length": body.length,
        "Access-Control-Allow-Origin": "*",
      });
      response.end(body);
      return;
    }
    if (path === "/cors-ok.png") {
      const [, body] = assets.images["rgb.png"];
      response.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Length": body.length,
        "Access-Control-Allow-Origin": "*",
      });
      response.end(body);
      return;
    }
    if (path === "/cors-denied.png" || path === "/foreign-extensionless" || path === "/download-only.png") {
      const [, body] = assets.images["indexed.png"];
      response.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Length": body.length,
      });
      response.end(body);
      return;
    }
    if (path === "/frame-cross.html") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end('<!doctype html><img src="/cors-ok.png" alt="cross-origin iframe">');
      return;
    }
    response.writeHead(404);
    response.end();
  });

  return new Promise((resolve) => {
    mainServer.listen(primaryPort, "127.0.0.1", () => {
      secondaryServer.listen(secondaryPort, "127.0.0.1", () => {
        resolve({
          primaryOrigin: `http://127.0.0.1:${primaryPort}`,
          secondaryOrigin: `http://127.0.0.1:${secondaryPort}`,
          manifest,
          close: () =>
            new Promise((done) => {
              mainServer.close(() => {
                secondaryServer.close(() => done());
              });
            }),
        });
      });
    });
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  startFixtureServers().then(({ primaryOrigin, secondaryOrigin }) => {
    console.log(`Fixture: ${primaryOrigin}`);
    console.log(`Secondary CORS fixture: ${secondaryOrigin}`);
  });
}
