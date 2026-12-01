import { createServer } from "node:http";

const images = {
  "fixture.png": ["image/png", "iVBORw0KGgoAAAANSUhEUgAAAAwAAAAICAIAAABChommAAAAFUlEQVR4nGMUbDvHQAgwEVQx7BUBAKO4AXWxyRojAAAAAElFTkSuQmCC"],
  "fixture.jpg": ["image/jpeg", "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAIAAwDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDKooor7I+GP//Z"],
  "fixture.webp": ["image/webp", "UklGRjoAAABXRUJQVlA4IC4AAAAQAgCdASoMAAgAAUAmJaACdLoB+AH4AAPIAP7rjl/9QWCsy/ew/+xmP2jP8bwA"],
  "fixture.avif": ["image/avif", "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAADrbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAETAAAAKwAAAChpaW5mAAAAAAABAAAAGmluZmUCAAAAAAEAAGF2MDFDb2xvcgAAAABqaXBycAAAAEtpcGNvAAAAFGlzcGUAAAAAAAAADAAAAAgAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBAAwAAAAAE2NvbHJuY2x4AAEADQAGgAAAABdpcG1hAAAAAAAAAAEAAQQBAoMEAAAAM21kYXQSAAoIGAyvtEBDQaEyHRTHh4ZlAgggnlAAAADLqtUYYGkgfTwKTT+k8Mqw"],
  "fixture.gif": ["image/gif", "R0lGODlhDAAIAIEAABGGzgAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAGQAAACwAAAAADAAIAAAIEgABCBxIsKDBgwgTKlzIsGHBgAAh+QQBGQABACwAAAAADAAIAIH/zUkAAAAAAAAAAAAIEgABCBxIsKDBgwgTKlzIsGHBgAA7"],
};
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="#1186ce"/></svg>';
const model = JSON.stringify({
  asset: { version: "2.0" },
  scenes: [{ nodes: [] }],
  scene: 0,
  images: [{ uri: "fixture.png" }],
  textures: [{ source: 0 }],
});
const json = Buffer.from(model);
const padded = Buffer.concat([json, Buffer.alloc((4 - json.length % 4) % 4, 32)]);
const glb = Buffer.alloc(20 + padded.length);
glb.writeUInt32LE(0x46546c67, 0);
glb.writeUInt32LE(2, 4);
glb.writeUInt32LE(glb.length, 8);
glb.writeUInt32LE(padded.length, 12);
glb.writeUInt32LE(0x4e4f534a, 16);
padded.copy(glb, 20);
const page = `<!doctype html><html lang="en"><meta charset="utf-8">
<title>FrilLens synthetic fixture</title>
<style>
:root{--accent:#1186ce}body{font:16px system-ui;padding:20px}
img,svg,video{width:48px;height:32px;object-fit:contain}
#sample{display:flex;gap:8px;align-items:center;padding:12px;color:white;
background:linear-gradient(135deg,var(--accent),#171717);border-radius:8px}
#background{width:100px;height:48px;background-image:url('/fixture.webp'),url('/fixture.png')}
#background::before{content:"";display:block;width:24px;height:24px;background-image:url('/fixture.gif')}
#grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}
</style><h1>Synthetic FrilLens fixture</h1>
<div id="grid"><img src="/fixture.png"><img src="/fixture.png">
<img src="/fixture.jpg"><img src="/fixture.avif"><img src="/fixture.gif">
<img src="/fixture.svg"><img srcset="/fixture.png 1x, /fixture.webp 2x" src="/fixture.png">
<img src="/fixture.png?sample=1"><video poster="/fixture.webp"></video>
<div id="background"></div>
<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#ffcd49"/></svg>
<img src="data:image/gif;base64,${images["fixture.gif"][1]}">
<img src="data:image/svg+xml,${encodeURIComponent(svg)}">
<img src="/missing.png"><img src="/unsupported.svg">
</div><button id="sample">Inspect this button</button>
<input type="text" value="SYNTHETIC_PRIVATE_INPUT" aria-label="Synthetic excluded input">
<button id="add">Add dynamic images</button><button id="revoke">Revoke Blob</button>
<button id="models">Load model metadata</button>
<script>
let blobUrl;
const gifBytes = Uint8Array.from(atob("${images["fixture.gif"][1]}"), c => c.charCodeAt(0));
function addImage(src) {
  const img = document.createElement("img"); img.src = src;
  document.querySelector("#grid").append(img);
}
blobUrl = URL.createObjectURL(new Blob([gifBytes], {type:"image/gif"}));
addImage(blobUrl);
document.querySelector("#revoke").onclick = () => URL.revokeObjectURL(blobUrl);
document.querySelector("#add").onclick = () => addImage("/fixture.svg?dynamic=1");
document.querySelector("#models").onclick = () => {
  Promise.all([fetch("/fixture.gltf"),fetch("/fixture.glb")]).then(r=>Promise.all(r.map(x=>x.arrayBuffer())));
};
</script></html>`;
const server = createServer((request, response) => {
  const path = new URL(request.url || "/", "http://127.0.0.1").pathname;
  let type, body;
  if (path === "/") { type = "text/html; charset=utf-8"; body = Buffer.from(page); }
  else if (path === "/fixture.svg") { type = "image/svg+xml"; body = Buffer.from(svg); }
  else if (path === "/unsupported.svg") { type = "image/svg+xml"; body = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><foreignObject width="10" height="10"/></svg>'); }
  else if (path === "/fixture.gltf") { type = "model/gltf+json"; body = json; }
  else if (path === "/fixture.glb") { type = "model/gltf-binary"; body = glb; }
  else if (Object.hasOwn(images, path.slice(1))) {
    const image = images[path.slice(1)];
    type = image[0]; body = Buffer.from(image[1], "base64");
  } else { response.writeHead(404); response.end(); return; }
  response.writeHead(200, {"Content-Type":type,"Content-Length":body.length,"Cache-Control":"no-store"});
  response.end(body);
});
server.listen(4178, "127.0.0.1", () => console.log("Fixture: http://127.0.0.1:4178"));
