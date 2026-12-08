import { describe, expect, it } from "vitest";
import {
  blobBinarySource,
  httpBinarySource,
  isStrongEtag,
  parseStrictContentRange,
} from "../lib/assets/binary-source";
import {
  deriveValidationStage,
  selectAcquisitionStrategy,
} from "../lib/assets/processing-policy";
import { MAX_ASSET_BYTES, MAX_MODEL_BYTES } from "../lib/assets/resource";
import { SessionResourceBudget } from "../lib/runtime/budget";
import type { Asset } from "../types/asset";

function makeAsset(overrides: Partial<Asset> = {}): Asset {
  return {
    id: 1,
    name: "sample.png",
    format: "png",
    category: "image",
    size: 1024,
    sources: ["dom"],
    ...overrides,
  };
}

describe("Shared binary source capabilities", () => {
  it("slices local Blobs for prefix, range, stream, and bounded complete reads", async () => {
    const payload = new Uint8Array(64);
    for (let i = 0; i < payload.length; i++) payload[i] = i;
    const source = blobBinarySource(
      new Blob([payload], { type: "image/png" }),
      "blob:test",
    );

    expect(source.length).toBe(64);
    expect(source.capabilities).toEqual({
      range: true,
      stream: true,
      complete: true,
    });

    const prefix = await source.readPrefix(16);
    expect(Array.from(prefix)).toEqual(Array.from(payload.subarray(0, 16)));

    const range = await source.readRange(20, 10);
    expect(range.offset).toBe(20);
    expect(range.totalLength).toBe(64);
    expect(Array.from(range.bytes)).toEqual(
      Array.from(payload.subarray(20, 30)),
    );

    const streamed: number[] = [];
    for await (const chunk of source.stream(new AbortController().signal)) {
      streamed.push(...chunk);
    }
    expect(streamed).toEqual(Array.from(payload));

    await expect(source.readComplete(32)).rejects.toThrow(/exceeds/);
    const full = await source.readComplete(64);
    expect(full.byteLength).toBe(64);
  });

  it("validates strict Content-Range and strong ETags", () => {
    expect(isStrongEtag('"abc123"')).toBe(true);
    expect(isStrongEtag('W/"weak"')).toBe(false);
    expect(isStrongEtag("")).toBe(false);

    expect(parseStrictContentRange("bytes 0-15/100", 0, 15)).toEqual({
      start: 0,
      end: 15,
      total: 100,
    });
    expect(parseStrictContentRange("bytes 1-15/100", 0, 15)).toBeNull();
    expect(parseStrictContentRange("bytes 0-16/100", 0, 15)).toBeNull();
    expect(parseStrictContentRange("bytes 0-100/100", 0, 100)).toBeNull();
  });

  it("handles HTTP 206 ranges and rejects changed ETag revisions", async () => {
    const data = new Uint8Array(100);
    for (let i = 0; i < data.length; i++) data[i] = i;
    let calls = 0;

    const source = httpBinarySource({
      url: "https://example.test/model.glb",
      fetchImpl: async (_url, init) => {
        calls++;
        const range = (init?.headers as Record<string, string>)?.Range;
        expect(range).toBeDefined();
        const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
        const start = Number(match?.[1] ?? 0);
        const end = Math.min(data.length - 1, Number(match?.[2] ?? 0));
        const slice = data.subarray(start, end + 1);
        const etag = calls === 1 ? '"rev-1"' : '"rev-2"';
        return new Response(slice, {
          status: 206,
          headers: {
            ETag: etag,
            "Content-Range": `bytes ${start}-${end}/${data.length}`,
          },
        });
      },
    });

    const first = await source.readRange(0, 16);
    expect(first.revision).toBe('"rev-1"');
    expect(first.totalLength).toBe(100);
    expect(first.bytes.byteLength).toBe(16);

    await expect(source.readRange(16, 16)).rejects.toThrow(
      /source revision changed/,
    );
  });

  it("does not buffer full body when server ignores Range and returns HTTP 200", async () => {
    let chunksPulled = 0;
    const source = httpBinarySource({
      url: "https://example.test/huge.png",
      fetchImpl: async () => {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            chunksPulled++;
            controller.enqueue(new Uint8Array(64).fill(chunksPulled));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Length": String(50 * 1024 * 1024) },
        });
      },
    });

    const prefix = await source.readPrefix(100);
    expect(prefix.byteLength).toBe(100);
    expect(chunksPulled).toBeLessThanOrEqual(3);
    expect(source.capabilities.range).toBe(false);
    expect(source.length).toBe(50 * 1024 * 1024);
  });
});

describe("Processing policy and independent asset states", () => {
  it("selects non-blanket strategies for large assets instead of rejecting them", () => {
    expect(
      selectAcquisitionStrategy({
        format: "png",
        size: MAX_ASSET_BYTES + 1024,
      }),
    ).toBe("stream");

    expect(
      selectAcquisitionStrategy({
        format: "glb",
        size: MAX_MODEL_BYTES + 1024,
      }),
    ).toBe("range");

    expect(
      selectAcquisitionStrategy({
        format: "ktx2",
        size: MAX_MODEL_BYTES + 1024,
      }),
    ).toBe("prefix");

    expect(
      selectAcquisitionStrategy({
        format: "webp",
        size: 120 * 1024 * 1024,
      }),
    ).toBe("stream");

    expect(
      selectAcquisitionStrategy({
        format: "mp4",
        size: 120 * 1024 * 1024,
      }),
    ).toBe("blocked");

    expect(
      selectAcquisitionStrategy({
        format: "mp4",
        size: 1024,
        mediaStatus: "protected",
      }),
    ).toBe("blocked");
  });

  it("derives accurate validation stages without conflating header check with payload validation", () => {
    expect(deriveValidationStage(makeAsset({ size: null }))).toBe(
      "not_checked",
    );
    expect(deriveValidationStage(makeAsset({ status: "loading" }))).toBe(
      "checking",
    );
    expect(
      deriveValidationStage(
        makeAsset({
          format: "glb",
          category: "model",
          advancedMetadata: {
            kind: "model",
            triangles: 1200,
            meshes: 2,
            coverage: "prefix_only",
          },
        }),
      ),
    ).toBe("header_inspected");
    expect(
      deriveValidationStage(
        makeAsset({
          format: "hdr",
          category: "image",
          advancedMetadata: {
            kind: "texture",
            width: 1024,
            height: 512,
            coverage: "validated_payload",
          },
        }),
      ),
    ).toBe("payload_validated");
    expect(
      deriveValidationStage(
        makeAsset({
          diagnostic: {
            stage: "network_acquisition",
            status: "size_limit_exceeded",
            reason: "session_budget_exceeded",
          },
        }),
      ),
    ).toBe("budget_exceeded");
  });
});

describe("Extended SessionResourceBudget", () => {
  it("tracks estimated GPU memory separately from JS/WASM cache and deduplicates revision work", async () => {
    const budget = new SessionResourceBudget({
      maxCacheBytes: 4 * 1024 * 1024,
      maxPendingBytes: 2 * 1024 * 1024,
      maxEstimatedGpuBytes: 8 * 1024 * 1024,
    });

    const tex = budget.reserveGpuEstimate(
      "tex:1",
      "gpu_texture",
      4 * 1024 * 1024,
    );
    const rt = budget.reserveGpuEstimate(
      "rt:1",
      "gpu_render_target",
      2 * 1024 * 1024,
    );
    expect(tex).not.toBeNull();
    expect(rt).not.toBeNull();
    expect(
      budget.reserveGpuEstimate("tex:2", "gpu_texture", 4 * 1024 * 1024),
    ).toBeNull();

    const snap = budget.snapshot();
    expect(snap.retainedBytes).toBe(0);
    expect(snap.estimatedGpuTextureBytes).toBe(4 * 1024 * 1024);
    expect(snap.estimatedGpuRenderTargetBytes).toBe(2 * 1024 * 1024);

    tex?.release();
    rt?.release();
    expect(budget.snapshot().estimatedGpuTextureBytes).toBe(0);
    expect(budget.snapshot().estimatedGpuRenderTargetBytes).toBe(0);

    let runs = 0;
    const p1 = budget.deduplicateWork("validate:1:0", async () => {
      runs++;
      return "ok";
    });
    const p2 = budget.deduplicateWork("validate:1:0", async () => {
      runs++;
      return "duplicate";
    });
    expect(await Promise.all([p1, p2])).toEqual(["ok", "ok"]);
    expect(runs).toBe(1);
    expect(budget.hasActiveWork("validate:1:0")).toBe(false);
  });
});
