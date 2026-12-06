import assert from "node:assert/strict";
import { createServer } from "node:http";

/**
 * Direct browser fixture verification:
 * - Positive raster & SVG Chromium decode checks
 * - Native animated APNG / WebP / GIF / AVIF ImageDecoder frame checks
 * - WebGL1 / WebGL2 / WebGPU capability checks
 * - Adversarial SVG isolation inside <img> (no script execution, no external leak)
 */
export async function verifyDirectBrowserFixtures(browser, primaryOrigin, manifest) {
  let trapHits = 0;
  const trapServer = createServer((_req, res) => {
    trapHits += 1;
    res.writeHead(200, { "Content-Type": "image/png" });
    res.end();
  });
  await new Promise((r) => trapServer.listen(0, "127.0.0.1", r));
  const trapPort = trapServer.address().port;

  const page = await browser.newPage();
  const unexpectedErrors = [];
  page.on("pageerror", (err) => unexpectedErrors.push(err.message));

  await page.goto(`${primaryOrigin}/`);
  await page.waitForTimeout(400);

  // Verify all positive raster and SVG fixtures render non-empty pixels in Chromium
  const decodeChecks = await page.evaluate(async (positiveNames) => {
    const out = [];
    for (const name of positiveNames) {
      const img = new Image();
      img.src = `/${name}`;
      try {
        await img.decode();
        const c = document.createElement("canvas");
        const w = Math.max(1, Math.min(64, img.naturalWidth));
        const h = Math.max(1, Math.min(64, img.naturalHeight));
        c.width = w;
        c.height = h;
        const ctx = c.getContext("2d");
        ctx.drawImage(img, 0, 0, w, h);
        const data = ctx.getImageData(0, 0, w, h).data;
        let nonZero = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] > 0) nonZero += 1;
        }
        out.push({ name, ok: nonZero > 0, w: img.naturalWidth, h: img.naturalHeight, nonZero });
      } catch (e) {
        out.push({ name, ok: false, error: String(e) });
      }
    }
    return out;
  }, manifest.expected.positiveImages);

  for (const item of decodeChecks) {
    assert.ok(item.ok, `Positive fixture failed Chromium decode: ${JSON.stringify(item)}`);
  }

  // Verify native animated tracks and composited pixel output.
  const animatedChecks = await page.evaluate(async () => {
    const targets = [
      ["/animated.apng", "image/png"],
      ["/animated.webp", "image/webp"],
      ["/fixture.gif", "image/gif"],
      ["/animated.avif", "image/avif"],
    ];
    const results = [];
    for (const [url, type] of targets) {
      const buf = await (await fetch(url)).arrayBuffer();
      if (!(await ImageDecoder.isTypeSupported(type))) {
        results.push({ url, supported: false });
        continue;
      }
      const dec = new ImageDecoder({ data: buf, type, preferAnimation: true });
      await dec.tracks.ready;
      const track = dec.tracks.selectedTrack;
      if (!track?.animated) {
        results.push({ url, supported: false });
        dec.close();
        continue;
      }
      const f0 = await dec.decode({ frameIndex: 0 });
      const f1 =
        track.frameCount > 1 ? await dec.decode({ frameIndex: track.frameCount - 1 }) : null;
      const sample = (vf) => {
        const c = document.createElement("canvas");
        c.width = 4;
        c.height = 4;
        c.getContext("2d").drawImage(vf.image, 0, 0, 4, 4);
        const px = Array.from(c.getContext("2d").getImageData(0, 0, 1, 1).data);
        vf.image.close();
        return px;
      };
      results.push({
        url,
        supported: true,
        durationUs: f0.image.duration,
        animated: track.animated,
        frameCount: track.frameCount,
        p0: sample(f0),
        p1: f1 ? sample(f1) : null,
      });
      dec.close();
    }
    return results;
  });
  for (const item of animatedChecks) {
    if (!item.supported && item.url === "/animated.avif") continue;
    assert.equal(item.animated, true, `${item.url} not detected as animated`);
    assert.equal(item.frameCount, item.url === "/animated.avif" ? 4 : 2);
    assert.ok(item.durationUs > 0, `${item.url} frame timing unavailable`);
    assert.notDeepEqual(item.p0, item.p1, `${item.url} frames identical`);
  }

  // Verify WebGL1 / WebGL2 / WebGPU checks on /graphics.html
  await page.goto(`${primaryOrigin}/graphics.html`);
  const gfx = await page.evaluate(() => window.__runGraphicsChecks());
  assert.equal(gfx.webgl1?.ok, true, `WebGL1 failed: ${JSON.stringify(gfx.webgl1)}`);
  assert.equal(gfx.webgl1?.draws, 1);
  assert.ok(gfx.webgl1?.center[3] > 0, "WebGL1 center pixel is transparent");
  assert.equal(gfx.webgl2?.ok, true, `WebGL2 failed: ${JSON.stringify(gfx.webgl2)}`);
  assert.ok(gfx.webgl2?.center[3] > 0, "WebGL2 center pixel is transparent");
  assert.ok(
    typeof gfx.webgpu?.supported === "boolean",
    "WebGPU feature detection must report explicit boolean",
  );

  // Adversarial SVG isolation inside <img>
  const xssResult = await page.evaluate(async (port) => {
    window.__xssTriggered = false;
    const malicious = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" onload="window.__xssTriggered=true"><script>window.__xssTriggered=true</script><image href="http://127.0.0.1:${port}/trap.png"/><rect width="32" height="32" fill="#1186ce"/></svg>`;
    const url = URL.createObjectURL(new Blob([malicious], { type: "image/svg+xml" }));
    const img = new Image();
    img.src = url;
    await img.decode();
    URL.revokeObjectURL(url);
    return { xss: window.__xssTriggered, w: img.naturalWidth, h: img.naturalHeight };
  }, trapPort);
  await page.waitForTimeout(150);
  assert.equal(xssResult.xss, false, "Malicious SVG script executed in <img>");
  assert.equal(trapHits, 0, "Malicious SVG leaked external request");

  await page.close();
  trapServer.close();
  assert.equal(
    unexpectedErrors.length,
    0,
    `Unexpected page errors: ${unexpectedErrors.join("; ")}`,
  );

  return { decodeChecks, animatedChecks, gfx };
}
