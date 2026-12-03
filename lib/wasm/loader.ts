interface CoreBindings {
  default: () => Promise<unknown>;
  abi_version: () => number;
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
