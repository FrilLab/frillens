import { createServer } from "node:http";

const images = {
  "fixture.png": [
    "image/png",
    "iVBORw0KGgoAAAANSUhEUgAAAAwAAAAICAIAAABChommAAAAFUlEQVR4nGMUbDvHQAgwEVQx7BUBAKO4AXWxyRojAAAAAElFTkSuQmCC",
  ],
  "fixture.jpg": [
    "image/jpeg",
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAIAAwDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDKooor7I+GP//Z",
  ],
  "fixture.webp": [
    "image/webp",
    "UklGRjoAAABXRUJQVlA4IC4AAAAQAgCdASoMAAgAAUAmJaACdLoB+AH4AAPIAP7rjl/9QWCsy/ew/+xmP2jP8bwA",
  ],
  "fixture.avif": [
    "image/avif",
    "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAADrbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAETAAAAKwAAAChpaW5mAAAAAAABAAAAGmluZmUCAAAAAAEAAGF2MDFDb2xvcgAAAABqaXBycAAAAEtpcGNvAAAAFGlzcGUAAAAAAAAADAAAAAgAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBAAwAAAAAE2NvbHJuY2x4AAEADQAGgAAAABdpcG1hAAAAAAAAAAEAAQQBAoMEAAAAM21kYXQSAAoIGAyvtEBDQaEyHRTHh4ZlAgggnlAAAADLqtUYYGkgfTwKTT+k8Mqw",
  ],
  "fixture.gif": [
    "image/gif",
    "R0lGODlhDAAIAIEAABGGzgAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAGQAAACwAAAAADAAIAAAIEgABCBxIsKDBgwgTKlzIsGHBgAAh+QQBGQABACwAAAAADAAIAIH/zUkAAAAAAAAAAAAIEgABCBxIsKDBgwgTKlzIsGHBgAA7",
  ],
};

const svg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="#1186ce"/></svg>';

const model = JSON.stringify({
  asset: { version: "2.0", generator: "FrilLens synthetic fixture" },
  scenes: [{ nodes: [] }],
  scene: 0,
  buffers: [{ byteLength: 16, uri: "fixture.bin" }],
  bufferViews: [{ buffer: 0, byteLength: 16 }],
  accessors: [{ bufferView: 0, type: "VEC3", count: 1 }],
  images: [{ uri: "fixture.png" }],
  textures: [{ source: 0 }],
  extensionsUsed: ["KHR_materials_unlit"],
});

const json = Buffer.from(model);
const padded = Buffer.concat([
  json,
  Buffer.alloc((4 - (json.length % 4)) % 4, 32),
]);
const glb = Buffer.alloc(20 + padded.length);
glb.writeUInt32LE(0x46546c67, 0);
glb.writeUInt32LE(2, 4);
glb.writeUInt32LE(glb.length, 8);
glb.writeUInt32LE(padded.length, 12);
glb.writeUInt32LE(0x4e4f534a, 16);
padded.copy(glb, 20);

// Synthetic KTX2 header (80 bytes)
const ktx2 = Buffer.alloc(80);
Buffer.from([
  0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
]).copy(ktx2, 0);
ktx2.writeUInt32LE(37, 12);
ktx2.writeUInt32LE(64, 20);
ktx2.writeUInt32LE(64, 24);
ktx2.writeUInt32LE(1, 28);
ktx2.writeUInt32LE(1, 32);
ktx2.writeUInt32LE(1, 36);
ktx2.writeUInt32LE(1, 40);
ktx2.writeUInt32LE(0, 44);

// Synthetic Radiance HDR header
const hdr = Buffer.from(
  "#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 16 +X 16\n" + "\x00".repeat(32),
);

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

const wgslShader = `struct Uniforms { color: vec4<f32> };
@group(0) @binding(0) var<uniform> u: Uniforms;
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
  return vec4<f32>(0.0, 0.0, 0.0, 1.0);
}
@fragment
fn fs_main() -> @location(0) vec4<f32> {
  return u.color;
}`;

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

// Synthetic 135-element regression SVG: 7 filters, 50 filter primitives, multiple gradients, masks, and blend modes.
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

const embeddedRasterSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48"><rect width="48" height="48" rx="8" fill="#171717"/><image href="data:image/png;base64,${images["fixture.png"][1]}" x="8" y="8" width="32" height="32"/></svg>`;

const animatedStandaloneSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40"><circle cx="20" cy="20" r="14" fill="none" stroke="#1186ce" stroke-width="4"><animate attributeName="opacity" values="1;0.3;1" dur="1200ms" repeatCount="indefinite"/></circle></svg>`;

const page = `<!doctype html><html lang="en"><meta charset="utf-8">
<title>FrilLens synthetic fixture</title>
<style>
:root{--accent:#1186ce}body{font:16px system-ui;padding:20px}
img,svg,video{width:48px;height:32px;object-fit:contain}
@keyframes pulse-box{0%{opacity:0.6;transform:scale(0.95)}100%{opacity:1;transform:scale(1)}}
#sample{display:flex;gap:8px;align-items:center;padding:12px;color:white;
background:linear-gradient(135deg,var(--accent),#171717);border-radius:8px;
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
<div id="grid"><img src="/fixture.png"><img src="/fixture.png">
<img src="/fixture.jpg"><img src="/fixture.avif"><img src="/fixture.gif">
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
<img src="data:image/gif;base64,${images["fixture.gif"][1]}">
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
const gifBytes = Uint8Array.from(atob("${images["fixture.gif"][1]}"), c => c.charCodeAt(0));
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
    fetch("/fixture.glb"),
    fetch("/fixture.ktx2"),
    fetch("/fixture.hdr"),
    fetch("/fixture.vert"),
    fetch("/fixture.frag"),
    fetch("/fixture.wgsl"),
  ]).then(r=>Promise.all(r.map(x=>x.arrayBuffer())));
};
document.querySelector("#draw").onclick = () => {
  const canvas = document.querySelector("#gl-canvas");
  const gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
  if (!gl) return;
  const vs = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(vs, ${JSON.stringify(vertShader)});
  gl.compileShader(vs);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  gl.shaderSource(fs, ${JSON.stringify(fragShader)});
  gl.compileShader(fs);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
  gl.useProgram(prog);
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0,0.5,-0.5,-0.5,0.5,-0.5]), gl.STATIC_DRAW);
  gl.clearColor(0.07, 0.52, 0.81, 1.0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
};
</script></html>`;

const server = createServer((request, response) => {
  const path = new URL(request.url || "/", "http://127.0.0.1").pathname;
  let type;
  let body;
  if (path === "/") {
    type = "text/html; charset=utf-8";
    body = Buffer.from(page);
  } else if (path === "/fixture.svg") {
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
  } else if (path === "/fixture.gltf") {
    type = "model/gltf+json";
    body = json;
  } else if (path === "/fixture.glb") {
    type = "model/gltf-binary";
    body = glb;
  } else if (path === "/fixture.ktx2") {
    type = "image/ktx2";
    body = ktx2;
  } else if (path === "/fixture.hdr") {
    type = "image/vnd.radiance";
    body = hdr;
  } else if (path === "/fixture.vert") {
    type = "x-shader/x-vertex";
    body = Buffer.from(vertShader);
  } else if (path === "/fixture.frag") {
    type = "x-shader/x-fragment";
    body = Buffer.from(fragShader);
  } else if (path === "/fixture.wgsl") {
    type = "text/wgsl";
    body = Buffer.from(wgslShader);
  } else if (Object.hasOwn(images, path.slice(1))) {
    const image = images[path.slice(1)];
    type = image[0];
    body = Buffer.from(image[1], "base64");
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

server.listen(4178, "127.0.0.1", () =>
  console.log("Fixture: http://127.0.0.1:4178"),
);
