import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { UserConfig } from "wxt";
import { staticBasisBindings } from "./basis-bindings";
import { localDecoderLibrary as library } from "./local-decoder-manifest";

function readDecoder(file: string, expected: string) {
  const path = fileURLToPath(import.meta.resolve(`three/addons/libs/${file}`));
  const bytes = readFileSync(path);
  if (createHash("sha256").update(bytes).digest("hex") !== expected)
    throw new Error(`Local decoder changed: ${file}`);
  return bytes;
}

const UMD_EXPORTS: Record<keyof typeof library, string> = {
  "frillens:draco":
    '"object"===typeof exports&&"object"===typeof module?module.exports=DracoDecoderModule:"function"===typeof define&&define.amd?define([],function(){return DracoDecoderModule}):"object"===typeof exports&&(exports.DracoDecoderModule=DracoDecoderModule);',
  "frillens:basis":
    "if (typeof exports === 'object' && typeof module === 'object')\n  module.exports = BASIS;\nelse if (typeof define === 'function' && define['amd'])\n  define([], () => BASIS);",
};

function stripUmdExport(source: string, name: keyof typeof library) {
  const trimmed = source.trimEnd();
  const footer = UMD_EXPORTS[name];
  if (!trimmed.endsWith(footer))
    throw new Error(`Unexpected UMD export in ${name}`);
  return trimmed.slice(0, -footer.length);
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
      const key = name as keyof typeof library;
      const decoder = library[key];
      const glue = readDecoder(
        decoder.base + decoder.glue,
        decoder.glueHash,
      ).toString("utf8");
      readDecoder(decoder.base + decoder.wasm, decoder.wasmHash);
      // Both pinned modules allocate via Emscripten's imported resize function.
      // Replace its maximum and clamp page-growth requests including overgrowth.
      const dense = glue.replaceAll("2147483648", String(96 * 1024 * 1024));
      if (dense === glue) throw new Error("Local decoder heap cap unavailable");
      const patched =
        key === "frillens:basis" ? staticBasisBindings(dense) : dense;
      const source = stripUmdExport(patched, key);
      return `${source}\nexport default ${decoder.name};\nexport { default as wasmUrl } from "three/addons/libs/${decoder.base}${decoder.wasm}?url";\n`;
    },
  };
}
