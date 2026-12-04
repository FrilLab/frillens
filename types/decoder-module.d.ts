declare module "frillens:draco" {
  export const wasmUrl: string;
  export default function createDecoder(options: {
    wasmBinary: ArrayBuffer;
    onModuleLoaded(value: unknown): void;
  }): void;
}

declare module "frillens:basis" {
  export const wasmUrl: string;
  export default function createDecoder(options: {
    wasmBinary: ArrayBuffer;
  }): Promise<unknown>;
}
