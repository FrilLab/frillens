import { describe, expect, it } from "vitest";
import {
  bundleObservedGltfDependencies,
  resolveSafeGltfDependencyUrl,
} from "../lib/assets/gltf-dependencies";
import {
  detectGpuTextureCapabilities,
  expectedTranscodedByteLength,
  selectBasisTarget,
  selectMipStartLevel,
} from "../lib/rendering/gpu-formats";
import { planModelRender } from "../lib/rendering/render-plan";

describe("GPU-compressed KTX2 format selection and mip planning", () => {
  it("selects optimal GPU compressed target and falls back to RGBA32 when unavailable", () => {
    expect(
      selectBasisTarget({ astc: true, bc7: true, etc2: true, s3tc: true }),
    ).toBe("astc");
    expect(
      selectBasisTarget({ astc: false, bc7: true, etc2: true, s3tc: true }),
    ).toBe("bc7");
    expect(
      selectBasisTarget({ astc: false, bc7: false, etc2: true, s3tc: true }),
    ).toBe("etc2");
    expect(
      selectBasisTarget(
        { astc: false, bc7: false, etc2: false, s3tc: true },
        { hasAlpha: false },
      ),
    ).toBe("bc1");
    expect(
      selectBasisTarget(
        { astc: false, bc7: false, etc2: false, s3tc: true },
        { hasAlpha: true },
      ),
    ).toBe("bc3");
    expect(
      selectBasisTarget({ astc: false, bc7: false, etc2: false, s3tc: false }),
    ).toBe("rgba32");
    expect(detectGpuTextureCapabilities(null)).toEqual({
      astc: false,
      bc7: false,
      etc2: false,
      s3tc: false,
    });
  });

  it("computes exact 4x4 block byte sizes and selects appropriate mip levels", () => {
    // 1024x1024: 256x256 blocks * 16B = 1 MiB (vs 4 MiB RGBA32)
    expect(expectedTranscodedByteLength(1024, 1024, "astc")).toBe(1024 * 1024);
    expect(expectedTranscodedByteLength(1024, 1024, "bc7")).toBe(1024 * 1024);
    expect(expectedTranscodedByteLength(1024, 1024, "bc1")).toBe(512 * 1024);
    expect(expectedTranscodedByteLength(1024, 1024, "rgba32")).toBe(
      4 * 1024 * 1024,
    );
    // Non-multiple-of-4 dimensions round up to blocks
    expect(expectedTranscodedByteLength(5, 5, "astc")).toBe(2 * 2 * 16);

    const mips = [
      { width: 2048, height: 2048 },
      { width: 1024, height: 1024 },
      { width: 512, height: 512 },
      { width: 256, height: 256 },
      { width: 128, height: 128 },
    ];
    expect(selectMipStartLevel(mips, 2048)).toBe(0);
    expect(selectMipStartLevel(mips, 512)).toBe(2);
    expect(selectMipStartLevel(mips, 256)).toBe(3);
    expect(selectMipStartLevel(mips, 64)).toBe(4);
  });
});

describe("Adaptive 3D render planning", () => {
  it("adapts texture quality instead of rejecting heavy 4K texture models", () => {
    const heavyTextures = [
      { width: 4096, height: 4096, levels: 13, isBasis: false },
      { width: 4096, height: 4096, levels: 13, isBasis: false },
      { width: 4096, height: 4096, levels: 13, isBasis: false },
    ];
    // Full 4K RGBA would exceed 32 MiB budget, so planner steps down cleanly
    const plan = planModelRender({
      mode: "interactive",
      geometryBytes: 4 * 1024 * 1024,
      meshCount: 8,
      drawCalls: 12,
      triangleCount: 45_000,
      materialCount: 3,
      textures: heavyTextures,
      decoderWorkspaceBytes: 8 * 1024 * 1024,
      renderTargetBytes: 4 * 1024 * 1024,
      availableGpuBudgetBytes: 32 * 1024 * 1024,
    });

    expect(plan.allowed).toBe(true);
    expect(plan.tier).toBe("reduced_textures");
    expect(plan.reducedQuality).toBe(true);
    expect(plan.maxTextureDimension).toBeLessThan(4096);
    expect(plan.estimatedGpuTotalBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
  });

  it("admits full resolution when GPU-compressed KTX2 fits budget", () => {
    const basisTextures = [
      { width: 2048, height: 2048, levels: 12, isBasis: true },
      { width: 2048, height: 2048, levels: 12, isBasis: true },
    ];
    const plan = planModelRender({
      mode: "interactive",
      geometryBytes: 2 * 1024 * 1024,
      meshCount: 4,
      drawCalls: 6,
      triangleCount: 20_000,
      materialCount: 2,
      textures: basisTextures,
      decoderWorkspaceBytes: 4 * 1024 * 1024,
      renderTargetBytes: 2 * 1024 * 1024,
      availableGpuBudgetBytes: 20 * 1024 * 1024,
      gpuCapabilities: { astc: true, bc7: false, etc2: false, s3tc: false },
    });

    expect(plan.allowed).toBe(true);
    expect(plan.tier).toBe("full");
    expect(plan.basisTarget).toBe("astc");
    expect(plan.reducedQuality).toBe(false);
  });

  it("reports exact rejection reasons for unsupported extensions, missing deps, and excessive geometry", () => {
    expect(
      planModelRender({
        mode: "interactive",
        geometryBytes: 1024,
        meshCount: 1,
        drawCalls: 1,
        triangleCount: 100,
        materialCount: 1,
        textures: [],
        decoderWorkspaceBytes: 0,
        renderTargetBytes: 1024,
        availableGpuBudgetBytes: 16 * 1024 * 1024,
        unsupportedRequiredExtension: true,
      }).rejectionReason,
    ).toBe("unsupported_extension");

    expect(
      planModelRender({
        mode: "interactive",
        geometryBytes: 1024,
        meshCount: 1,
        drawCalls: 1,
        triangleCount: 100,
        materialCount: 1,
        textures: [],
        decoderWorkspaceBytes: 0,
        renderTargetBytes: 1024,
        availableGpuBudgetBytes: 16 * 1024 * 1024,
        missingDependencies: 2,
      }).rejectionReason,
    ).toBe("missing_dependency");

    expect(
      planModelRender({
        mode: "interactive",
        geometryBytes: 128 * 1024 * 1024,
        meshCount: 1000,
        drawCalls: 2000,
        triangleCount: 5_000_000,
        materialCount: 10,
        textures: [],
        decoderWorkspaceBytes: 0,
        renderTargetBytes: 1024,
        availableGpuBudgetBytes: 64 * 1024 * 1024,
      }).rejectionReason,
    ).toBe("budget_exceeded");
  });
});

describe("Observed glTF dependency resolution", () => {
  it("bundles observed .bin, .png, and .ktx2 dependencies into a self-contained local glTF", async () => {
    const modelUrl =
      "https://assets.example.test/models/AnisotropyBarnLamp/glTF/AnisotropyBarnLamp.gltf";
    const gltf = {
      asset: { version: "2.0" },
      buffers: [{ uri: "AnisotropyBarnLamp.bin", byteLength: 4 }],
      images: [
        { uri: "lamp_baseColor.png" },
        { uri: "lamp_normal.ktx2", mimeType: "image/ktx2" },
      ],
    };
    const observed = new Map([
      [
        "https://assets.example.test/models/AnisotropyBarnLamp/glTF/AnisotropyBarnLamp.bin",
        {
          url: "https://assets.example.test/models/AnisotropyBarnLamp/glTF/AnisotropyBarnLamp.bin",
          mime: "application/octet-stream",
          bytes: new Uint8Array([1, 2, 3, 4]),
        },
      ],
      [
        "https://assets.example.test/models/AnisotropyBarnLamp/glTF/lamp_baseColor.png",
        {
          url: "https://assets.example.test/models/AnisotropyBarnLamp/glTF/lamp_baseColor.png",
          mime: "image/png",
          bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        },
      ],
      [
        "https://assets.example.test/models/AnisotropyBarnLamp/glTF/lamp_normal.ktx2",
        {
          url: "https://assets.example.test/models/AnisotropyBarnLamp/glTF/lamp_normal.ktx2",
          mime: "image/ktx2",
          bytes: new Uint8Array([0xab, 0x4b, 0x54, 0x58]),
        },
      ],
    ]);

    const result = bundleObservedGltfDependencies(
      modelUrl,
      new TextEncoder().encode(JSON.stringify(gltf)),
      observed,
    );
    expect(result.ok).toBe(true);
    expect(result.resolvedCount).toBe(3);
    expect(result.derivedBlob).toBeDefined();
    if (!result.derivedBlob) throw new Error("missing derived blob");

    const bundled = JSON.parse(await result.derivedBlob.text()) as typeof gltf;
    expect(bundled.buffers[0]?.uri).toMatch(
      /^data:application\/octet-stream;base64,/,
    );
    expect(bundled.images[0]?.uri).toMatch(/^data:image\/png;base64,/);
    expect(bundled.images[1]?.uri).toMatch(/^data:image\/ktx2;base64,/);
  });

  it("rejects unobserved dependencies, credentials, unsafe schemes, and invalid extensions", () => {
    const modelUrl = "https://assets.example.test/models/scene.gltf";

    expect(
      resolveSafeGltfDependencyUrl(
        modelUrl,
        "https://user:pass@evil.test/a.bin",
      ),
    ).toEqual({ error: "credential_bearing_url" });
    expect(
      resolveSafeGltfDependencyUrl(modelUrl, "file:///etc/passwd"),
    ).toEqual({ error: "unsupported_scheme" });
    expect(resolveSafeGltfDependencyUrl(modelUrl, "payload.js")).toEqual({
      error: "unsupported_dependency_extension",
    });

    const gltf = {
      asset: { version: "2.0" },
      buffers: [{ uri: "missing.bin", byteLength: 4 }],
    };
    const res = bundleObservedGltfDependencies(
      modelUrl,
      new TextEncoder().encode(JSON.stringify(gltf)),
      new Map(),
    );
    expect(res.ok).toBe(false);
    expect(res.missingUris).toEqual(["missing.bin"]);
  });
});
