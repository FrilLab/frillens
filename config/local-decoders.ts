import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { UserConfig } from "wxt";
import { staticBasisBindings } from "./basis-bindings.ts";

const library = {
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

export const packagedDecoderWasm = Object.values(library).map(
  ({ wasm, wasmHash }) => ({
    wasm,
    wasmHash,
  }),
);

function readDecoder(file: string, expected: string) {
  const path = fileURLToPath(import.meta.resolve(`three/addons/libs/${file}`));
  const bytes = readFileSync(path);
  if (createHash("sha256").update(bytes).digest("hex") !== expected)
    throw new Error(`Local decoder changed: ${file}`);
  return bytes;
}

type ViteConfig = Awaited<ReturnType<NonNullable<UserConfig["vite"]>>>;
type WorkerPlugins = ReturnType<
  NonNullable<NonNullable<ViteConfig["worker"]>["plugins"]>
>;

export function localDecoders(): WorkerPlugins[number] {
  return {
    name: "frillens-local-decoders",
    resolveId(source) {
      return Object.hasOwn(library, source) ? `\0${source}` : null;
    },
    load(id) {
      const name = id.slice(1);
      if (!id.startsWith("\0") || !Object.hasOwn(library, name)) return null;
      const decoder = library[name as keyof typeof library];
      const glue = readDecoder(
        decoder.base + decoder.glue,
        decoder.glueHash,
      ).toString("utf8");
      readDecoder(decoder.base + decoder.wasm, decoder.wasmHash);
      // Both pinned modules allocate via Emscripten's imported resize function.
      // Replace its maximum and clamp page-growth requests including overgrowth.
      const dense = glue.replaceAll("2147483648", String(96 * 1024 * 1024));
      if (dense === glue) throw new Error("Local decoder heap cap unavailable");
      const source =
        name === "frillens:basis" ? staticBasisBindings(dense) : dense;
      return `${source}\nexport default ${decoder.name};\nexport { default as wasmUrl } from "three/addons/libs/${decoder.base}${decoder.wasm}?url";\n`;
    },
  };
}
