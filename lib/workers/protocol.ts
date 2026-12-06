import type {
  MediaFormat,
  ModelFormat,
  TextureFormat,
} from "../../types/asset";
import type { FontDetails } from "../../types/font";
import type { ModelDetails, TextureMetadata } from "../../types/model";
import type { PixelAnalysisResult } from "../../types/semantic";
import type { ShaderLanguage, ShaderStage } from "../../types/shader";
import type { BinaryDetails } from "../assets/binary-inspection";
import type { GlbRangeSample } from "../assets/glb-range";
import type {
  DependencyResolutionRequest,
  RenderAdmission,
} from "../assets/model";
import type { analyzeShaderMetadata } from "../shaders/analyze";
import type { IsoStatus, StreamMediaFormat } from "../wasm/iso";
import type {
  StreamHdrPreviewResult,
  StreamRasterFormat,
  StreamRasterResult,
} from "../wasm/raster";

export interface StreamInspection {
  scope: "container";
  status: IsoStatus;
  bytes: number;
}

export interface ArchiveEntry {
  name: string;
  blob: Blob;
}

export type ArchivePart =
  | ArchiveEntry
  | {
      kind: "media";
      name: string;
      size: number | null;
      format: StreamMediaFormat;
    }
  | { kind: "chunk"; bytes: Uint8Array }
  | { kind: "end" };

export interface ModelInspection {
  details: ModelDetails;
  dependencies: DependencyResolutionRequest[];
}

export type Job =
  | {
      operation: "model.render-admission";
      blob: Blob;
      format: ModelFormat;
      thumbnail?: boolean;
    }
  | { operation: "font.inspect"; blob: Blob; format: FontDetails["format"] }
  | { operation: "model.metadata"; blob: Blob }
  | { operation: "model.metadata.ranges"; sample: GlbRangeSample }
  | { operation: "model.inspect"; blob: Blob; format: ModelFormat }
  | {
      operation: "model.texture";
      blob: Blob;
      format: ModelFormat;
      imageIndex: number;
    }
  | { operation: "texture.inspect"; blob: Blob; format: TextureFormat }
  | {
      operation: "shader.inspect";
      source: string;
      language: ShaderLanguage;
      stage: ShaderStage;
    }
  | {
      operation: "archive.write";
      entries: ArchiveEntry[];
      output: WritableStream<Uint8Array>;
    }
  | {
      operation: "archive.stream";
      entries: ReadableStream<ArchivePart>;
      output: WritableStream<Uint8Array>;
    }
  | { operation: "media.inspect"; blob: Blob }
  | { operation: "media.validate"; blob: Blob; format: MediaFormat }
  | {
      operation: "media.stream";
      stream: ReadableStream<Uint8Array>;
      format: StreamMediaFormat;
      size: number | null;
    }
  | {
      operation: "raster.stream";
      stream: ReadableStream<Uint8Array>;
      format: StreamRasterFormat;
      size: number | null;
    }
  | {
      operation: "hdr.preview";
      blob: Blob;
      targetWidth: number;
      targetHeight: number;
    }
  | {
      operation: "semantic.pixel-analyze";
      pixels: Uint8ClampedArray;
      width: number;
      height: number;
    };

export type JobResult<T extends Job> = T extends { operation: "model.texture" }
  ? Blob
  : T extends { operation: "media.inspect" }
    ? BinaryDetails
    : T extends { operation: "media.stream" }
      ? StreamInspection
      : T extends { operation: "raster.stream" }
        ? StreamRasterResult
        : T extends { operation: "hdr.preview" }
          ? StreamHdrPreviewResult
          : T extends { operation: "semantic.pixel-analyze" }
            ? PixelAnalysisResult
            : T extends { operation: "font.inspect" }
              ? FontDetails
              : T extends { operation: "model.render-admission" }
                ? RenderAdmission
                : T extends {
                      operation:
                        | "model.inspect"
                        | "model.metadata"
                        | "model.metadata.ranges";
                    }
                  ? ModelInspection
                  : T extends { operation: "texture.inspect" }
                    ? TextureMetadata
                    : T extends { operation: "shader.inspect" }
                      ? ReturnType<typeof analyzeShaderMetadata>
                      : true;

export interface JobId {
  id: number;
  session: number;
}

export type Request = JobId & ({ kind: "run"; job: Job } | { kind: "cancel" });
export type Response = JobId &
  (
    | { kind: "progress"; completed: number; total: number }
    | { kind: "result"; result: JobResult<Job> }
    | { kind: "error"; code: "invalid" | "limit" | "unavailable" }
    | { kind: "cancelled" }
  );

export function hasJobId(
  value: unknown,
): value is JobId & Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    Number.isSafeInteger(value.id) &&
    "session" in value &&
    Number.isSafeInteger(value.session)
  );
}

export function matchesResult(job: Job, value: unknown): boolean {
  if (
    job.operation === "media.validate" ||
    job.operation === "archive.write" ||
    job.operation === "archive.stream"
  )
    return value === true;
  if (typeof value !== "object" || value === null) return false;
  switch (job.operation) {
    case "media.stream":
      return (
        "scope" in value &&
        value.scope === "container" &&
        "bytes" in value &&
        typeof value.bytes === "number" &&
        Number.isSafeInteger(value.bytes) &&
        value.bytes >= 0 &&
        "status" in value &&
        typeof value.status === "string" &&
        [
          "valid",
          "invalid",
          "incomplete",
          "limit",
          "protected",
          "unavailable",
        ].includes(value.status)
      );
    case "font.inspect":
      return (
        "format" in value &&
        value.format === job.format &&
        "family" in value &&
        typeof value.family === "string"
      );
    case "model.render-admission":
      return "allowed" in value && typeof value.allowed === "boolean";
    case "model.texture":
      return (
        value instanceof Blob &&
        value.size > 0 &&
        value.size <= 16 * 1024 * 1024 &&
        ["image/png", "image/jpeg", "image/webp", "image/ktx2"].includes(
          value.type,
        )
      );
    case "model.inspect":
    case "model.metadata":
    case "model.metadata.ranges":
      return (
        "details" in value &&
        typeof value.details === "object" &&
        value.details !== null &&
        "dependencies" in value &&
        Array.isArray(value.dependencies) &&
        value.dependencies.length <= 200
      );
    case "texture.inspect":
      return (
        "format" in value &&
        value.format === job.format &&
        "width" in value &&
        typeof value.width === "number"
      );
    case "shader.inspect":
      return (
        "size" in value &&
        typeof value.size === "number" &&
        "entryPoints" in value &&
        Array.isArray(value.entryPoints)
      );
    case "media.inspect":
      return !Array.isArray(value);
    case "raster.stream":
      return (
        "status" in value &&
        typeof value.status === "string" &&
        "width" in value &&
        typeof value.width === "number" &&
        "height" in value &&
        typeof value.height === "number"
      );
    case "hdr.preview":
      return (
        "status" in value &&
        typeof value.status === "string" &&
        "pixels" in value &&
        value.pixels instanceof Float32Array
      );
    case "semantic.pixel-analyze":
      return (
        "sampleWidth" in value &&
        typeof value.sampleWidth === "number" &&
        "sampleHeight" in value &&
        typeof value.sampleHeight === "number" &&
        "grayscaleRatio" in value &&
        typeof value.grayscaleRatio === "number" &&
        "normalMapLikelihood" in value &&
        typeof value.normalMapLikelihood === "number"
      );
  }
}
