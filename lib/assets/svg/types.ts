export const SVG_NS = "http://www.w3.org/2000/svg";
export const XLINK_NS = "http://www.w3.org/1999/xlink";
export const XML_NS = "http://www.w3.org/XML/1998/namespace";

export type SvgStatus =
  | "loading"
  | "ready"
  | "source_unavailable"
  | "invalid_svg"
  | "rendering_failed"
  | "export_restricted"
  | "size_limit_exceeded";

export type SvgDiagnosticStage =
  | "discovery"
  | "response_availability"
  | "permission_check"
  | "network_acquisition"
  | "sanitization"
  | "download_initiation"
  | "download_completion"
  | "mime_classification"
  | "decoding"
  | "xml_parsing"
  | "security_validation"
  | "reconstruction"
  | "browser_decoding"
  | "thumbnail_generation"
  | "detail_preview"
  | "export_preparation"
  | "download";

export interface SvgDiagnostic {
  stage: SvgDiagnosticStage;
  status: SvgStatus;
  reason: string;
  sanitization?: SvgSanitizationReport;
}

export type SvgExportMode =
  | "original"
  | "sanitized"
  | "reconstructed"
  | "png_fallback"
  | "restricted";

export interface SvgSanitizationReport {
  removedElements: number;
  removedAttributes: number;
  cssIssues: number;
  reasons: string[];
  revalidated: boolean;
}

export interface SvgExportDecision {
  mode: SvgExportMode;
  allowed: boolean;
  reason?: string;
  strippedFeatures?: string[];
  sanitization?: SvgSanitizationReport;
  svgText?: string;
}

export interface SvgMotion {
  property: string;
  values: string[];
  times: number[];
  duration: number;
  repeat: number;
  easing?: string;
}

export interface SvgNodeStyle {
  index: number;
  tag: string;
  values: Record<string, string>;
  motion?: SvgMotion[];
}

export type SvgDependencyStatus =
  | "resolved"
  | "awaiting_dependency"
  | "missing_symbol"
  | "source_unavailable"
  | "permission_required"
  | "unsupported_external_dependency"
  | "resource_budget_exceeded"
  | "invalid_svg"
  | "unsafe_payload";

export interface SvgExternalDependencyRef {
  canonicalUrl: string;
  fragmentId: string;
  rawHref: string;
}

export interface SvgHint {
  color?: string;
  fill?: string;
  stroke?: string;
  bounds?: [number, number, number, number];
  nodes?: SvgNodeStyle[];
  reducedMotion?: boolean;
  baseUri?: string;
}

export interface ResolvedSvg {
  code: string;
  original?: string;
  name?: string;
  reconstructed?: boolean;
  hasReconstructedAnimation?: boolean;
  diagnostic?: SvgDiagnostic;
  dependencyStatus?: SvgDependencyStatus;
  externalRefs?: SvgExternalDependencyRef[];
  hint?: SvgHint;
}

export interface SvgParsedStats {
  elementCount: number;
  maxDepth: number;
  filterCount: number;
  filterPrimitiveCount: number;
  maxPrimitivesPerFilter: number;
  embeddedImageBytes: number;
  hasScripts: boolean;
  hasEventHandlers: boolean;
  hasForeignObject: boolean;
  hasExternalRefs: boolean;
  hasAnimations: boolean;
}

export interface SvgPipelineResult {
  originalSource: string;
  reconstructedSource?: string;
  previewSource: string;
  previewBlob: Blob;
  exportDecision: SvgExportDecision;
  hasReconstructedAnimation: boolean;
  status: SvgStatus;
  diagnostic?: SvgDiagnostic;
}

export const SVG_BUDGETS = {
  maxNetworkBytes: 5 * 1024 * 1024,
  maxInlineBytes: 256 * 1024,
  maxInlineTotalBytes: 2 * 1024 * 1024,
  maxInlineResults: 60,
  maxElements: 10_000,
  maxDepth: 128,
  maxFilters: 64,
  maxFilterPrimitives: 512,
  maxPrimitivesPerFilter: 64,
  maxRefExpansion: 10_000,
  maxRefDepth: 32,
  maxEmbeddedImageBytes: 1024 * 1024,
  maxDecodedPixels: 40_000_000,
  maxStyleLength: 64 * 1024,
  maxNodeStylesPerSvg: 256,
  maxNodeStylesPerScan: 2048,
  maxAnimationsPerSvg: 24,
} as const;

export class SvgStageError extends Error {
  readonly diagnostic: SvgDiagnostic;

  constructor(
    message: string,
    stage: SvgDiagnosticStage,
    status: SvgStatus,
    reason: string,
  ) {
    super(message);
    this.name = "SvgStageError";
    this.diagnostic = { stage, status, reason };
  }
}
