export type ShaderLanguage = "glsl" | "wgsl";

export type ShaderStage =
  | "vertex"
  | "fragment"
  | "compute"
  | "multi"
  | "unknown";

export type ShaderSourceKind = "network" | "dom-script" | "runtime-hook";

export type ShaderCompileStatus = "unobserved" | "compiled" | "failed";

export interface ShaderUniform {
  kind:
    | "uniform"
    | "binding"
    | "attribute"
    | "output"
    | "struct"
    | "block"
    | "interface";
  resource?:
    | "sampler"
    | "texture"
    | "storageTexture"
    | "storageBuffer"
    | "uniformBuffer";
  type: string;
  name: string;
  binding?: string;
}

export interface ShaderEntry {
  id: number;
  name: string;
  language: ShaderLanguage;
  stage: ShaderStage;
  stages?: ShaderStage[];
  stageConfidence?: "observed" | "inferred";
  compileStatus?: ShaderCompileStatus;
  confidence: "confirmed" | "inferred";
  sourceKind: ShaderSourceKind;
  size: number;
  lines: number;
  version: string | null;
  entryPoints: string[];
  workgroups?: string[];
  uniforms: ShaderUniform[];
  parseWarnings?: string[];
  partial?: boolean;
  source: string;
}
