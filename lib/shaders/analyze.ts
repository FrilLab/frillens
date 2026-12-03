import type {
  ShaderEntry,
  ShaderLanguage,
  ShaderStage,
  ShaderUniform,
} from "../../types/shader";

export const MAX_SHADERS = 60;
export const MAX_SHADER_BYTES = 256 * 1024;
export const MAX_SHADER_TOTAL_BYTES = 2 * 1024 * 1024;

export interface ShaderClassification {
  language: ShaderLanguage;
  stageHint: ShaderStage;
  confidence: "confirmed" | "inferred";
}

const MIME_MAP: Record<string, ShaderClassification> = {
  "application/glsl": {
    language: "glsl",
    stageHint: "unknown",
    confidence: "confirmed",
  },
  "text/x-glsl": {
    language: "glsl",
    stageHint: "unknown",
    confidence: "confirmed",
  },
  "x-shader/x-vertex": {
    language: "glsl",
    stageHint: "vertex",
    confidence: "confirmed",
  },
  "x-shader/x-fragment": {
    language: "glsl",
    stageHint: "fragment",
    confidence: "confirmed",
  },
  "application/wgsl": {
    language: "wgsl",
    stageHint: "unknown",
    confidence: "confirmed",
  },
  "text/wgsl": {
    language: "wgsl",
    stageHint: "unknown",
    confidence: "confirmed",
  },
};

const EXT_MAP: Record<string, ShaderClassification> = {
  glsl: { language: "glsl", stageHint: "unknown", confidence: "inferred" },
  vert: { language: "glsl", stageHint: "vertex", confidence: "inferred" },
  vs: { language: "glsl", stageHint: "vertex", confidence: "inferred" },
  frag: { language: "glsl", stageHint: "fragment", confidence: "inferred" },
  fs: { language: "glsl", stageHint: "fragment", confidence: "inferred" },
  comp: { language: "glsl", stageHint: "compute", confidence: "inferred" },
  wgsl: { language: "wgsl", stageHint: "unknown", confidence: "inferred" },
};

export function classifyShaderResource(
  mimeType: string,
  urlPath: string,
): ShaderClassification | null {
  const mime = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (Object.hasOwn(MIME_MAP, mime)) {
    return MIME_MAP[mime] ?? null;
  }
  // Never misclassify JS/HTML/CSS/JSON as shaders.
  if (
    mime &&
    ![
      "text/plain",
      "application/octet-stream",
      "application/x-shader",
    ].includes(mime)
  ) {
    return null;
  }
  const ext = urlPath.split(".").pop()?.toLowerCase() ?? "";
  return Object.hasOwn(EXT_MAP, ext) ? (EXT_MAP[ext] ?? null) : null;
}

export function validateShaderSource(text: string): boolean {
  if (!text || text.trim().length === 0) return false;
  const bytes = new TextEncoder().encode(text).length;
  if (bytes === 0 || bytes > MAX_SHADER_BYTES) return false;
  // Reject NUL or unexpected binary control characters (allow \t, \n, \r).
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) return false;
  }
  return true;
}

export function decodeShaderContent(content: string, encoding: string): string {
  if (encoding === "base64") {
    if (content.length > Math.ceil(MAX_SHADER_BYTES / 3) * 4) {
      throw new Error("oversize");
    }
    const binary = atob(content);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    if (bytes.length === 0 || bytes.length > MAX_SHADER_BYTES) {
      throw new Error("oversize");
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!validateShaderSource(text)) throw new Error("invalid shader source");
    return text;
  }
  if (encoding === "") {
    if (!validateShaderSource(content))
      throw new Error("invalid shader source");
    return content;
  }
  throw new Error("unsupported encoding");
}

/**
 * Strips line and block comments (supporting nested block comments for WGSL)
 * while preserving newlines so line-oriented directives stay accurate.
 */
export function stripShaderComments(
  source: string,
  nestedBlockComments: boolean,
): { stripped: string; unclosedComment: boolean } {
  const out: string[] = [];
  let i = 0;
  let blockDepth = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (blockDepth === 0) {
      if (ch === "/" && next === "/") {
        i += 2;
        while (i < source.length && source[i] !== "\n") i += 1;
        out.push(" ");
        continue;
      }
      if (ch === "/" && next === "*") {
        blockDepth = 1;
        i += 2;
        out.push(" ");
        continue;
      }
      if (ch === '"' || ch === "'") {
        const quote = ch;
        out.push(" ");
        i += 1;
        while (i < source.length && source[i] !== "\n") {
          const character = source[i++];
          if (character === quote) break;
          if (character === "\\" && source[i] !== "\n") i += 1;
        }
        continue;
      }
      out.push(ch ?? "");
      i += 1;
    } else {
      if (nestedBlockComments && ch === "/" && next === "*") {
        blockDepth += 1;
        i += 2;
      } else if (ch === "*" && next === "/") {
        blockDepth -= 1;
        i += 2;
      } else {
        if (ch === "\n") out.push("\n");
        i += 1;
      }
    }
  }
  return { stripped: out.join(""), unclosedComment: blockDepth > 0 };
}

function checkBraceBalance(stripped: string): boolean {
  let depth = 0;
  for (let i = 0; i < stripped.length; i++) {
    if (stripped[i] === "{") depth += 1;
    else if (stripped[i] === "}") {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

export function inferShaderStages(
  language: ShaderLanguage,
  strippedSource: string,
  hint: ShaderStage = "unknown",
): ShaderStage[] {
  if (hint !== "unknown" && hint !== "multi") return [hint];
  if (language === "wgsl") {
    const found = new Set<ShaderStage>();
    for (const entry of wgslFunctions(strippedSource)) {
      const stage = /@(vertex|fragment|compute)\b/.exec(entry[1] ?? "")?.[1];
      if (stage === "vertex" || stage === "fragment" || stage === "compute")
        found.add(stage);
    }
    return [...found];
  }
  strippedSource = stripGlslDirectives(strippedSource);
  if (/\blocal_size_[xyz]\b/.test(strippedSource)) return ["compute"];
  if (
    /\bgl_Position\b|\bgl_VertexID\b|\bgl_InstanceID\b/.test(strippedSource)
  ) {
    return ["vertex"];
  }
  if (
    /\bgl_FragColor\b|\bgl_FragData\b|\bgl_FragCoord\b|\bdiscard\s*;/.test(
      strippedSource,
    )
  ) {
    return ["fragment"];
  }
  // GLSL ES 3.00 fragment output declaration without vertex outputs
  if (
    /(?:^|\n)\s*(?:layout\s*\([^)]*\)\s*)?out\s+\w+\s+\w+\s*;/.test(
      strippedSource,
    )
  ) {
    return ["fragment"];
  }
  return [];
}

export function inferShaderStage(
  language: ShaderLanguage,
  source: string,
  hint: ShaderStage = "unknown",
): ShaderStage {
  if (hint !== "unknown") return hint;
  const { stripped } = stripShaderComments(source, language === "wgsl");
  const stages = inferShaderStages(language, stripped, hint);
  if (stages.length === 0) return "unknown";
  if (stages.length === 1) return stages[0] ?? "unknown";
  return "multi";
}

// Includes continued GLSL preprocessor lines. No macro expansion is attempted.
function stripGlslDirectives(source: string): string {
  return source.replace(/^[ \t]*#(?:[^\r\n]*\\\r?\n)*[^\r\n]*/gm, "");
}

function wgslFunctions(source: string) {
  return source.matchAll(
    /((?:@[a-zA-Z_]\w*(?:[ \t]*\([^()]{0,160}\))?\s*)+)\bfn\s+([a-zA-Z_]\w*)/g,
  );
}

function analyzeGlsl(
  stripped: string,
  uniforms: ShaderUniform[],
  entryPoints: string[],
): { version: string | null } {
  let version: string | null = null;
  const verMatch = /^\s*#version\s+([^\r\n]{1,32})/m.exec(stripped);
  if (verMatch?.[1]) version = verMatch[1].trim();

  // Strip preprocessor lines before declaration scanning so #define doesn't confuse parser
  const codeOnly = stripGlslDirectives(stripped);

  // Uniform / buffer blocks: layout(...) uniform BlockName { ... } instance?;
  const blockPattern =
    /(?:layout\s*\(([^)]*)\)\s*)?\b(uniform|buffer)\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\{[^}]*\}\s*([a-zA-Z_][a-zA-Z0-9_]*(?:\s*\[\s*\d*\s*\])?)?\s*;/g;
  for (const m of codeOnly.matchAll(blockPattern)) {
    if (uniforms.length >= 60) break;
    const layout = m[1]?.trim();
    const blockName = m[3] ?? "";
    const instance = m[4]?.trim();
    uniforms.push({
      kind: "block",
      type: blockName,
      name: instance ? `${blockName} (${instance})` : blockName,
      ...(layout ? { binding: `layout(${layout})` } : {}),
    });
  }

  // Struct declarations
  const structPattern = /\bstruct\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\{[^}]*\}\s*;/g;
  for (const m of codeOnly.matchAll(structPattern)) {
    if (uniforms.length >= 60) break;
    uniforms.push({
      kind: "struct",
      type: "struct",
      name: m[1] ?? "",
    });
  }

  // Strip brace bodies so local variables inside functions/blocks aren't treated as globals
  let topLevel = "";
  let depth = 0;
  for (let i = 0; i < codeOnly.length; i++) {
    const ch = codeOnly[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") depth = Math.max(0, depth - 1);
    else if (depth === 0) topLevel += ch;
  }

  // Top-level declarations: optional layout(...) + qualifier + optional precision + type + comma-separated names
  const declPattern =
    /(?:layout\s*\(([^)]*)\)\s*)?\b(uniform|attribute|in|out|varying)\s+(?:(?:lowp|mediump|highp)\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\s+([^;]+);/g;
  for (const m of topLevel.matchAll(declPattern)) {
    if (uniforms.length >= 60) break;
    const layout = m[1]?.trim();
    const rawQual = m[2] ?? "uniform";
    const type = m[3] ?? "";
    const namesPart = m[4] ?? "";
    const kind: ShaderUniform["kind"] =
      rawQual === "uniform"
        ? "uniform"
        : rawQual === "out"
          ? "output"
          : "attribute";
    for (const rawDecl of namesPart.split(",")) {
      if (uniforms.length >= 60) break;
      const cleanName = rawDecl.split("=")[0]?.trim() ?? "";
      if (!cleanName) continue;
      uniforms.push({
        kind,
        type,
        name: cleanName,
        ...(layout ? { binding: `layout(${layout})` } : {}),
      });
    }
  }

  if (/\bvoid\s+main\s*\([^()]*\)\s*\{/.test(codeOnly)) {
    entryPoints.push("main");
  }
  return { version };
}

function analyzeWgsl(
  stripped: string,
  uniforms: ShaderUniform[],
  entryPoints: string[],
): void {
  // Match @group/@binding in either order before `var`
  const varPattern =
    /((?:@(?:group|binding)\s*\(\s*\d+\s*\)\s*)+)\s*var(?:<([^>]+)>)?\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*([^;=]+)/g;
  for (const m of stripped.matchAll(varPattern)) {
    if (uniforms.length >= 60) break;
    const attrs = m[1] ?? "";
    const groupMatch = /@group\s*\(\s*(\d+)\s*\)/.exec(attrs);
    const bindMatch = /@binding\s*\(\s*(\d+)\s*\)/.exec(attrs);
    const space = m[2]?.trim();
    const name = m[3] ?? "";
    const type = (m[4] ?? "").trim().slice(0, 64);
    const bindingStr = [
      groupMatch ? `@group(${groupMatch[1]})` : "",
      bindMatch ? `@binding(${bindMatch[1]})` : "",
      space ? `<${space}>` : "",
    ]
      .filter(Boolean)
      .join(" ");
    const resource = /^sampler(?:_comparison)?$/.test(type)
      ? "sampler"
      : type.startsWith("texture_storage_")
        ? "storageTexture"
        : type.startsWith("texture_")
          ? "texture"
          : /^storage(?:,|$)/.test(space ?? "")
            ? "storageBuffer"
            : space === "uniform"
              ? "uniformBuffer"
              : undefined;
    uniforms.push({
      kind: "binding",
      ...(resource ? { resource } : {}),
      type,
      name,
      ...(bindingStr ? { binding: bindingStr } : {}),
    });
  }

  const structPattern = /\bstruct\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\{/g;
  for (const m of stripped.matchAll(structPattern)) {
    if (uniforms.length >= 60) break;
    uniforms.push({
      kind: "struct",
      type: "struct",
      name: m[1] ?? "",
    });
  }

  const interfacePattern =
    /@(?:location|builtin)\s*\(\s*([a-zA-Z_][a-zA-Z0-9_]*|\d+)\s*\)\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*([a-zA-Z_][a-zA-Z0-9_]*(?:<[^>\r\n]{1,48}>)?)/g;
  for (const match of stripped.matchAll(interfacePattern)) {
    if (uniforms.length >= 60) break;
    const [, location, name, type] = match;
    if (location && name && type)
      uniforms.push({
        kind: "interface",
        name,
        type,
        binding: match[0].slice(0, match[0].indexOf(")") + 1),
      });
  }

  for (const m of wgslFunctions(stripped)) {
    if (entryPoints.length >= 16) break;
    const stage = /@(vertex|fragment|compute)\b/.exec(m[1] ?? "")?.[1];
    if (stage) entryPoints.push(`@${stage} ${m[2]}`);
  }
}

function workgroupDeclarations(
  source: string,
  language: ShaderLanguage,
): string[] {
  const code = language === "glsl" ? stripGlslDirectives(source) : source;
  const pattern =
    language === "wgsl"
      ? /@workgroup_size\s*\(([^()]{1,96})\)/g
      : /\blayout\s*\(([^()]{1,160})\)\s*in\s*;/g;
  const groups = new Set<string>();
  const regions =
    language === "wgsl"
      ? [...wgslFunctions(code)].flatMap((entry) =>
          /@compute\b/.test(entry[1] ?? "") ? [entry[1] ?? ""] : [],
        )
      : [code];
  for (const match of regions.flatMap((region) => [
    ...region.matchAll(pattern),
  ])) {
    const declaration = match[1];
    if (
      !declaration ||
      (language === "glsl" && !/\blocal_size_[xyz]\s*=/.test(declaration))
    )
      continue;
    groups.add(declaration.trim().replace(/\s+/g, " "));
    if (groups.size >= 16) break;
  }
  return [...groups];
}

export function analyzeShaderMetadata(
  source: string,
  language: ShaderLanguage,
  stageHint: ShaderStage = "unknown",
): Pick<
  ShaderEntry,
  | "stage"
  | "stages"
  | "stageConfidence"
  | "size"
  | "lines"
  | "version"
  | "entryPoints"
  | "uniforms"
  | "workgroups"
  | "parseWarnings"
  | "partial"
> {
  const size = new TextEncoder().encode(source).length;
  const lines = source.split(/\r?\n/).length;
  const { stripped, unclosedComment } = stripShaderComments(
    source,
    language === "wgsl",
  );
  const warnings: string[] = [];
  if (unclosedComment) warnings.push("unclosed_comment");
  if (!checkBraceBalance(stripped)) warnings.push("unbalanced_braces");

  const stages = inferShaderStages(language, stripped, stageHint);
  const stage: ShaderStage =
    stageHint !== "unknown"
      ? stageHint
      : stages.length === 1
        ? (stages[0] ?? "unknown")
        : stages.length > 1
          ? "multi"
          : "unknown";
  const stageConfidence: "observed" | "inferred" =
    stageHint !== "unknown" ? "observed" : "inferred";

  const uniforms: ShaderUniform[] = [];
  const entryPoints: string[] = [];
  let version: string | null = null;

  if (language === "glsl") {
    version = analyzeGlsl(stripped, uniforms, entryPoints).version;
  } else {
    analyzeWgsl(stripped, uniforms, entryPoints);
  }

  if (entryPoints.length === 0) {
    warnings.push("no_entry_point_detected");
  }

  const workgroups = workgroupDeclarations(stripped, language);
  return {
    stage,
    stages,
    stageConfidence,
    size,
    lines,
    version,
    entryPoints,
    uniforms,
    ...(workgroups.length ? { workgroups } : {}),
    ...(warnings.length > 0 ? { parseWarnings: warnings, partial: true } : {}),
  };
}
