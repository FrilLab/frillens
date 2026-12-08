import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  completeBufferLimitForFormat,
  selectAcquisitionStrategy,
} from "../lib/assets/processing-policy";
import {
  decodeHdrPreview,
  parseRadianceHeader,
} from "../lib/rendering/hdr-decode";
import { createAssetSessionBudget } from "../lib/runtime/budget";
import { createOperationScope } from "../lib/runtime/session";
import { QaEvidenceRecorder } from "../scripts/e2e/evidence.mjs";

function makeSyntheticHdr(width: number, height: number): Uint8Array {
  const header = new TextEncoder().encode(
    `#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${height} +X ${width}\n`,
  );
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    pixels[i * 4] = 160;
    pixels[i * 4 + 1] = 128;
    pixels[i * 4 + 2] = 96;
    pixels[i * 4 + 3] = 129;
  }
  const out = new Uint8Array(header.length + pixels.length);
  out.set(header, 0);
  out.set(pixels, header.length);
  return out;
}

describe("Runtime integration verification", () => {
  it("decodes Radiance HDR through the incremental scanline decoder into bounded linear Float32 output", () => {
    const hdr = makeSyntheticHdr(64, 32);
    const parsed = parseRadianceHeader(hdr);
    expect(parsed.width).toBe(64);
    expect(parsed.height).toBe(32);

    const decoded = decodeHdrPreview(hdr, { maxWidth: 16, maxHeight: 16 });
    expect(decoded.sourceWidth).toBe(64);
    expect(decoded.sourceHeight).toBe(32);
    expect(decoded.width).toBe(16);
    expect(decoded.height).toBe(8);
    expect(decoded.pixels.length).toBe(16 * 8 * 4);
    expect(decoded.pixels[0]).toBeGreaterThan(0);
    expect(decoded.pixels[3]).toBe(1);
  });

  it("routes large assets to bounded streaming/range paths instead of blocking on legacy complete-buffer caps", () => {
    const largePngBytes =
      completeBufferLimitForFormat("png") + 10 * 1024 * 1024;
    expect(
      selectAcquisitionStrategy({
        format: "png",
        size: largePngBytes,
        observedSize: largePngBytes,
      }),
    ).toBe("stream");

    const largeGlbBytes = completeBufferLimitForFormat("glb") + 8 * 1024 * 1024;
    expect(
      selectAcquisitionStrategy({
        format: "glb",
        size: largeGlbBytes,
        observedSize: largeGlbBytes,
      }),
    ).toBe("range");

    const largeHdrBytes = completeBufferLimitForFormat("hdr") + 4 * 1024 * 1024;
    expect(
      selectAcquisitionStrategy({
        format: "hdr",
        size: largeHdrBytes,
        observedSize: largeHdrBytes,
      }),
    ).toBe("stream");

    // Retired media never enters the visual asset acquisition pipeline.
    expect(
      selectAcquisitionStrategy({
        format: "mp4",
        size: largePngBytes,
        observedSize: largePngBytes,
      }),
    ).toBe("blocked");

    // Protected media never bypasses policy
    expect(
      selectAcquisitionStrategy({
        format: "mp4",
        size: 1024,
        observedSize: 1024,
        mediaStatus: "protected",
      }),
    ).toBe("blocked");
  });

  it("propagates cancellation to active tasks and releases session budget reservations", () => {
    const budget = createAssetSessionBudget();
    const scope = createOperationScope();
    const op = scope.begin();
    let aborted = false;

    const reservation = budget.reserveRead("stream-job-1", 1024 * 1024);
    expect(reservation).not.toBeNull();
    expect(budget.snapshot().pendingBytes).toBe(1024 * 1024);

    op.signal.addEventListener("abort", () => {
      aborted = true;
      reservation?.release();
    });

    scope.invalidate();
    expect(aborted).toBe(true);
    expect(op.signal.aborted).toBe(true);
    expect(budget.snapshot().pendingBytes).toBe(0);
  });

  it("generates structured qa-artifacts evidence (summary.md, results.json, diagnostics, metrics)", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "frillens-qa-"));
    try {
      const recorder = new QaEvidenceRecorder({
        rootDir: tmpDir,
        profile: "quick",
        browserVersion: "136.0.0.0",
        commitSha: "deadbeef1234",
      });
      recorder.recordMetric("totalDurationMs", 1234);
      recorder.addScenario({
        group: "wasm-runtime",
        name: "hdr-scanline-preview",
        status: "passed",
        durationMs: 42,
        expected: "Bounded HDR preview decodes cleanly",
        observed: "Decoded 64x32 -> 16x8 linear RGBA",
        wasmEvidence: { module: "frillens_bg.wasm", invoked: true },
      });
      const diag = recorder.writeDiagnostic("sample-diag.json", { ok: true });
      recorder.addScenario({
        group: "security",
        name: "svg-isolation",
        status: "passed",
        durationMs: 15,
        expected: "No script execution in <img>",
        observed: "0 trap hits, xss=false",
        diagnostics: diag,
      });

      const report = recorder.finalize();
      expect(fs.existsSync(report.resultsPath)).toBe(true);
      expect(fs.existsSync(report.summaryPath)).toBe(true);
      expect(fs.existsSync(report.metricsPath)).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, "screenshots"))).toBe(true);
      expect(
        fs.existsSync(path.join(tmpDir, "diagnostics", "sample-diag.json")),
      ).toBe(true);
      expect(report.payload.counts).toEqual({
        total: 2,
        passed: 2,
        failed: 0,
        skipped: 0,
      });
      const md = fs.readFileSync(report.summaryPath, "utf8");
      expect(md).toContain("FrilLens Browser QA Evidence (quick)");
      expect(md).toContain("deadbeef1234");
      expect(md).toContain("hdr-scanline-preview");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
