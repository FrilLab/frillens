import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  analyzeShaderMetadata,
  classifyShaderResource,
  decodeShaderContent,
  MAX_SHADER_BYTES,
} from "../lib/shaders/analyze";
import {
  createShaderSession,
  type ShaderCandidate,
} from "../lib/shaders/devtools";

describe("shader analysis", () => {
  it("reports declared workgroups without scanning comments or directives", () => {
    expect(
      analyzeShaderMetadata(
        "// @workgroup_size(42)\n@compute @workgroup_size(BLOCK, 2) fn run() {}",
        "wgsl",
      ).workgroups,
    ).toEqual(["BLOCK, 2"]);
    expect(
      analyzeShaderMetadata(
        "#define HIDDEN layout(local_size_x=99) in;\nlayout(local_size_x=8, local_size_y=4) in;\nvoid main() {}",
        "glsl",
      ).workgroups,
    ).toEqual(["local_size_x=8, local_size_y=4"]);
  });

  it("scans adjacent WGSL attributes and skips quoted or detached declarations", () => {
    const source = `
"@compute fn quoted() {}"
@fragment; fn helper() {}
@binding (1) @group (0) var<uniform> exposure: f32;
@vertex @must_use fn vertex_main() {}
@fragment fn fragment_main() {}`;
    const metadata = analyzeShaderMetadata(source, "wgsl");
    expect(metadata.entryPoints).toEqual([
      "@vertex vertex_main",
      "@fragment fragment_main",
    ]);
    expect(metadata.stages).toEqual(["vertex", "fragment"]);
    expect(metadata.uniforms[0]?.binding).toBe(
      "@group(0) @binding(1) <uniform>",
    );
    const glsl = [
      "#define FAKE \u005c",
      "void main() { gl_Position = vec4(0.0); }",
      'const fake = "uniform sampler2D unused;";',
      "void main();",
    ].join("\n");
    const withoutEntry = analyzeShaderMetadata(glsl, "glsl");
    expect(withoutEntry.entryPoints).toEqual([]);
    expect(withoutEntry.uniforms).toEqual([]);
    expect(withoutEntry.stage).toBe("unknown");
  });

  it("distinguishes MIME-confirmed vs path-inferred shaders and rejects JS", () => {
    expect(classifyShaderResource("application/wgsl", "/a.txt")).toEqual({
      language: "wgsl",
      stageHint: "unknown",
      confidence: "confirmed",
    });
    expect(classifyShaderResource("text/plain", "/shaders/test.frag")).toEqual({
      language: "glsl",
      stageHint: "fragment",
      confidence: "inferred",
    });
    expect(
      classifyShaderResource("application/javascript", "/shader.glsl"),
    ).toBeNull();
  });

  it("extracts GLSL version, uniforms, and stage", () => {
    const glsl = `#version 300 es
precision mediump float;
uniform vec2 u_resolution;
in vec2 a_pos;
void main() {
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;
    const meta = analyzeShaderMetadata(glsl, "glsl");
    expect(meta.stage).toBe("vertex");
    expect(meta.version).toBe("300 es");
    expect(meta.entryPoints).toEqual(["main"]);
    expect(meta.uniforms).toEqual([
      { kind: "uniform", type: "vec2", name: "u_resolution" },
      { kind: "attribute", type: "vec2", name: "a_pos" },
    ]);
  });

  it("extracts WGSL bindings, entry points, and compute stage", () => {
    const wgsl = `@group(0) @binding(1) var<storage, read_write> data: array<f32>;
@compute @workgroup_size(64)
fn main_compute() {}`;
    const meta = analyzeShaderMetadata(wgsl, "wgsl");
    expect(meta.stage).toBe("compute");
    expect(meta.entryPoints).toEqual(["@compute main_compute"]);
    expect(meta.uniforms).toEqual([
      {
        kind: "binding",
        resource: "storageBuffer",
        type: "array<f32>",
        name: "data",
        binding: "@group(0) @binding(1) <storage, read_write>",
      },
    ]);
  });

  it("distinguishes sampled textures, samplers, storage textures, and stage interface members", () => {
    const result = analyzeShaderMetadata(
      `
      @group(0) @binding(0) var depth: texture_depth_2d;
      @group(0) @binding(1) var cmp: sampler_comparison;
      @group(1) @binding(0) var target: texture_storage_2d<rgba8unorm, write>;
      @workgroup_size(999); fn helper() {}
      @vertex fn vertex_main(@location(0) point: vec3<f32>) -> @builtin(position) vec4<f32> {}
    `,
      "wgsl",
    );
    expect(result.uniforms.map((item) => item.resource ?? item.kind)).toEqual([
      "texture",
      "sampler",
      "storageTexture",
      "interface",
    ]);
    expect(result.workgroups).toBeUndefined();
  });

  it("rejects binary control characters and oversized shaders", () => {
    expect(() => decodeShaderContent("\x00\x01\x02", "")).toThrow();
    expect(() =>
      decodeShaderContent("a".repeat(MAX_SHADER_BYTES + 1), ""),
    ).toThrow();
  });
});

describe("shader DevTools session", () => {
  const reqListeners = new Set<(e: unknown) => void>();
  const navListeners = new Set<() => void>();

  beforeEach(() => {
    vi.stubGlobal("chrome", {
      devtools: {
        inspectedWindow: {
          eval: vi.fn((expr: string, cb: (r: unknown, e: unknown) => void) => {
            if (expr.includes("timeOrigin")) {
              cb({ timeOrigin: 1000 }, undefined);
            } else if (expr.includes("querySelectorAll")) {
              cb(
                [
                  {
                    type: "x-shader/x-fragment",
                    id: "inline-frag",
                    source: "void main() { gl_FragColor = vec4(1.0); }",
                  },
                ],
                undefined,
              );
            } else {
              cb({ ok: true, active: false, entries: [] }, undefined);
            }
          }),
        },
        network: {
          getHAR: vi.fn((cb: (log: { entries: unknown[] }) => void) =>
            cb({ entries: [] }),
          ),
          onRequestFinished: {
            addListener: (fn: (e: unknown) => void) => reqListeners.add(fn),
            removeListener: (fn: (e: unknown) => void) =>
              reqListeners.delete(fn),
          },
          onNavigated: {
            addListener: (fn: () => void) => navListeners.add(fn),
            removeListener: (fn: () => void) => navListeners.delete(fn),
          },
        },
      },
    });
  });

  afterEach(() => {
    reqListeners.clear();
    navListeners.clear();
    vi.unstubAllGlobals();
  });

  it("discovers inline shader script tags and clears on navigation", async () => {
    let items: ShaderCandidate[] = [];
    const session = createShaderSession(
      (next) => {
        items = next;
      },
      () => {},
      () => {},
    );
    session.start();
    expect(items).toHaveLength(1);
    const first = items[0];
    expect(first?.name).toBe("inline-frag.glsl");
    if (!first) throw new Error("missing item");
    const entry = await session.read(first);
    expect(entry.stage).toBe("fragment");
    for (const fn of navListeners) fn();
    expect(items).toHaveLength(0);
    session.dispose();
  });
});
