interface CoreBindings {
  default: () => Promise<unknown>;
  abi_version: () => number;
}

let core: Promise<CoreBindings> | undefined;

export function loadCore() {
  core ??= (async () => {
    const location = new URL("/wasm/frillens.js", self.location.origin);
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
