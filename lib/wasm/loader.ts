interface CoreBindings {
  default: () => Promise<unknown>;
  abi_version: () => number;
  inspect_font: (bytes: Uint8Array) =>
    | {
        format: () => string;
        family: () => string;
        style: () => string;
        license: () => string;
        glyphs: () => number;
        weight: () => number;
        full_name: () => string;
        postscript: () => string;
        ascent: () => number;
        descent: () => number;
        width: () => number;
        units_per_em: () => number;
        sample_coverage: () => string;
        axes_count: () => number;
        axis_values: (index: number) => Float32Array;
        axis_tag: (index: number) => string;
        free: () => void;
      }
    | undefined;
  raster_header: (bytes: Uint8Array) => Uint32Array;
  GlbHeaders: new (
    prefix: Uint8Array,
    total: number,
  ) => {
    chunk: (header: Uint8Array) => number;
    finished: () => boolean;
    free: () => void;
  };
  ZipArchive: new (
    fileBacked: boolean,
  ) => {
    begin: (name: string, size: number, deflate: boolean) => Uint8Array;
    begin_unknown: (name: string) => Uint8Array;
    append: (chunk: Uint8Array) => Uint8Array;
    end: () => Uint8Array;
    finish: () => Uint8Array;
    free: () => void;
  };
  Mp3Validation: CoreBindings["WaveValidation"];
  WaveValidation: new () => {
    push: (chunk: Uint8Array) => number;
    finish: () => number;
    free: () => void;
  };
  IsoValidation: new (
    quicktime: boolean,
  ) => {
    push: (chunk: Uint8Array) => number;
    finish: () => number;
    free: () => void;
  };
  RasterStreamValidation: new (
    formatCode: number,
  ) => {
    push: (chunk: Uint8Array) => number;
    finish: () => number;
    meta: () => Uint32Array;
    free: () => void;
  };
  HdrStreamDecoder: new (
    targetWidth: number,
    targetHeight: number,
  ) => {
    push: (chunk: Uint8Array) => number;
    finish: () => number;
    dimensions: () => Uint32Array;
    format: () => string;
    orientation: () => string;
    take_pixels: () => Float32Array;
    free: () => void;
  };
  inspect_ktx2_prefix: (bytes: Uint8Array, totalFileLen: number) => Uint32Array;
}

let core: Promise<CoreBindings> | undefined;

export function loadCore() {
  core ??= (async () => {
    const location = new URL("/wasm/frillens.js", self.location.href);
    const bindings: CoreBindings = await import(
      /* @vite-ignore */ location.href
    );
    await bindings.default();
    if (bindings.abi_version() !== 2) throw new Error("incompatible core");
    return bindings;
  })().catch((error: unknown) => {
    core = undefined;
    console.warn("[frillens:wasm] Failed to initialize Rust/WASM core:", error);
    throw error;
  });
  return core;
}
