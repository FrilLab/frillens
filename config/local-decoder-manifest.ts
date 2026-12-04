export const localDecoderLibrary = {
  "frillens:draco": {
    name: "DracoDecoderModule",
    base: "draco/gltf/",
    glue: "draco_wasm_wrapper.js",
    wasm: "draco_decoder.wasm",
    glueHash:
      "8bb2952d2ba7d67e1414f8df819410cb0434a666be53f671fff75f68843d76f6",
    wasmHash:
      "a680d927bed9cb864ddbd63521868891af2bfbe755092761b4837487618df8ac",
  },
  "frillens:basis": {
    name: "BASIS",
    base: "basis/",
    glue: "basis_transcoder.js",
    wasm: "basis_transcoder.wasm",
    glueHash:
      "8478b5b6d6b74e7d3082b89f6417321d8d1dc0307f2b30d4484bb11b441696a1",
    wasmHash:
      "6cf17dc889352c42e9acf8897107978d127005fe3386c36a0e3845e27967630a",
  },
} as const;

export const packagedDecoderWasm = Object.values(localDecoderLibrary).map(
  ({ wasm, wasmHash }) => ({
    wasm,
    wasmHash,
  }),
);
