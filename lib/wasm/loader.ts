interface CoreBindings {
  default: () => Promise<unknown>;
  abi_version: () => number;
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
    append: (chunk: Uint8Array) => Uint8Array;
    end: () => Uint8Array;
    finish: () => Uint8Array;
    free: () => void;
  };
  IsoValidation: new (
    quicktime: boolean,
  ) => {
    push: (chunk: Uint8Array) => number;
    finish: () => number;
    free: () => void;
  };
}

let core: Promise<CoreBindings> | undefined;

export function loadCore() {
  core ??= (async () => {
    const location = new URL("/wasm/frillens.js", self.location.href);
    const bindings: CoreBindings = await import(
      /* @vite-ignore */ location.href
    );
    await bindings.default();
    if (bindings.abi_version() !== 1) throw new Error("incompatible core");
    return bindings;
  })().catch((error: unknown) => {
    core = undefined;
    throw error;
  });
  return core;
}
