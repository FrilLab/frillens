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

const NODE_BRANCHES: Record<
  keyof typeof library,
  { target: string; replacement: string }
> = {
  "frillens:draco": {
    target:
      'if(Ua){var Va=require("fs"),pa=require("path");U=fa?pa.dirname(U)+"/":__dirname+"/";var Wa=function(e,b){e=e.startsWith("file://")?new URL(e):pa.normalize(e);return Va.readFileSync(e,b?void 0:"utf8")};var ma=function(e){e=Wa(e,!0);e.buffer||(e=new Uint8Array(e));return e};var na=function(e,\nb,c){e=e.startsWith("file://")?new URL(e):pa.normalize(e);Va.readFile(e,function(d,g){d?c(d):b(g.buffer)})};1<process.argv.length&&process.argv[1].replace(/\\\\/g,"/");process.argv.slice(2);a.inspect=function(){return"[Emscripten Module object]"}}else ',
    replacement: "var Wa,ma,na;",
  },
  "frillens:basis": {
    target:
      'if(ENVIRONMENT_IS_NODE){var fs=require("fs");var nodePath=require("path");scriptDirectory=__dirname+"/";readBinary=filename=>{filename=isFileURI(filename)?new URL(filename):nodePath.normalize(filename);var ret=fs.readFileSync(filename);return ret};readAsync=(filename,binary=true)=>{filename=isFileURI(filename)?new URL(filename):nodePath.normalize(filename);return new Promise((resolve,reject)=>{fs.readFile(filename,binary?undefined:"utf8",(err,data)=>{if(err)reject(err);else resolve(binary?data.buffer:data)})})};if(!Module["thisProgram"]&&process.argv.length>1){thisProgram=process.argv[1].replace(/\\\\/g,"/")}arguments_=process.argv.slice(2);quit_=(status,toThrow)=>{process.exitCode=status;throw toThrow}}else ',
    replacement: "",
  },
};

export function stripNodeBranch(source: string, name: keyof typeof library) {
  const { target, replacement } = NODE_BRANCHES[name];
  if (!source.includes(target))
    throw new Error(`Unexpected Node.js branch in ${name}`);
  const browserOnly = source.replace(target, replacement);
  if (/\brequire\s*\(\s*["'](?:fs|path)["']\s*\)/.test(browserOnly))
    throw new Error(`Remaining Node.js require() in ${name}`);
  return browserOnly;
}

const MEDIAINFO_FIND_WASM =
  "function findWasmBinary() {\n    if (Module['locateFile']) return locateFile('MediaInfoModule.wasm')\n    return new URL('MediaInfoModule.wasm', import.meta.url).href\n  }";

const MEDIAINFO_FIND_WASM_STRICT =
  "function findWasmBinary() {\n    if (Module['locateFile']) return locateFile('MediaInfoModule.wasm')\n    throw new Error('MediaInfoModule.wasm requires locateFile')\n  }";

export function patchMediaInfoWasmFallback(source: string) {
  if (!source.includes(MEDIAINFO_FIND_WASM))
    throw new Error(
      "Unexpected mediainfo.js findWasmBinary() fallback structure",
    );
  return source.replace(MEDIAINFO_FIND_WASM, MEDIAINFO_FIND_WASM_STRICT);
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
      const browserOnly = stripNodeBranch(patched, key);
      const source = stripUmdExport(browserOnly, key);
      return `${source}\nexport default ${decoder.name};\nexport { default as wasmUrl } from "three/addons/libs/${decoder.base}${decoder.wasm}?url";\n`;
    },
  };
}

export function mediaInfoWasmPlugin(): WorkerPlugins[number] {
  return {
    name: "frillens-mediainfo-wasm",
    enforce: "pre",
    transform(code, id) {
      const normalized = id.replaceAll("\\", "/").split("?")[0] ?? "";
      if (!normalized.endsWith("/mediainfo.js/dist/esm-bundle/index.js"))
        return null;
      return { code: patchMediaInfoWasmFallback(code), map: null };
    },
  };
}
