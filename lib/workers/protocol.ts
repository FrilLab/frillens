import type {
  ModelFormat,
  ModelPreviewFailure,
  TextureFormat,
} from "../../types/asset";
import type { FontDetails } from "../../types/font";
import type { ModelDetails, TextureMetadata } from "../../types/model";
import type { PixelAnalysisResult } from "../../types/semantic";
import type { BinaryDetails } from "../assets/binary-inspection";
import type { GlbRangeSample } from "../assets/glb-range";
import { MAX_RENDER_GLB_BYTES } from "../assets/glb-writer";
import type {
  DependencyResolutionRequest,
  RenderAdmission,
} from "../assets/model";
import type { ModelStage } from "../assets/model-progress";
import {
  type DiskRasterPreview,
  MAX_DISK_RASTER_BYTES,
  MAX_DISK_RASTER_PREVIEW_BYTES,
  reducedRasterSize,
} from "../assets/raster-preview-policy";
import type {
  StreamHdrPreviewResult,
  StreamRasterFormat,
  StreamRasterResult,
} from "../wasm/raster";

export interface ArchiveEntry {
  name: string;
  blob: Blob;
}

export type ArchivePart = ArchiveEntry;

export interface ModelInspection {
  details: ModelDetails;
  dependencies: DependencyResolutionRequest[];
  thumbnailAdmission?: RenderAdmission;
}

export interface ModelStreamInspection extends ModelInspection {
  sourceBytes: number;
  preview?: Blob;
  previewFailure?: ModelPreviewFailure;
  /** What a detail preview keeps. Absent for card geometry. */
  previewDetail?: "full" | "textures_reduced" | "geometry";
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
  | {
      operation: "model.stream";
      stream: ReadableStream<Uint8Array>;
      size: number | null;
      /** Cards need compact geometry; the detail view keeps its materials. */
      preview: false | "card" | "detail";
    }
  | { operation: "model.metadata.ranges"; sample: GlbRangeSample }
  | {
      operation: "model.inspect";
      blob: Blob;
      format: ModelFormat;
      thumbnail?: boolean;
    }
  | {
      operation: "model.texture";
      blob: Blob;
      format: ModelFormat;
      imageIndex: number;
    }
  | { operation: "texture.inspect"; blob: Blob; format: TextureFormat }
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
  | {
      operation: "raster.disk-preview";
      stream: ReadableStream<Uint8Array>;
      format: StreamRasterFormat;
      size: number | null;
      edge: 180 | 1024;
    }
  | { operation: "raster.inspect"; blob: Blob }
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

export type JobResult<T extends Job> = T extends {
  operation: "raster.disk-preview";
}
  ? DiskRasterPreview
  : LegacyJobResult<T>;

type LegacyJobResult<T extends Job> = T extends { operation: "model.texture" }
  ? Blob
  : T extends { operation: "model.stream" }
    ? ModelStreamInspection
    : T extends { operation: "raster.inspect" }
      ? BinaryDetails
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
                    : true;

export interface JobId {
  id: number;
  session: number;
}

export type Request = JobId & ({ kind: "run"; job: Job } | { kind: "cancel" });
export type Response = JobId &
  (
    | {
        kind: "progress";
        completed: number;
        total: number;
        stage?: ModelStage;
      }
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
  if (job.operation === "archive.write" || job.operation === "archive.stream")
    return value === true;
  if (typeof value !== "object" || value === null) return false;
  switch (job.operation) {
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
    case "model.stream":
      if (
        !("sourceBytes" in value) ||
        typeof value.sourceBytes !== "number" ||
        !Number.isSafeInteger(value.sourceBytes) ||
        value.sourceBytes < 20 ||
        value.sourceBytes > 0xffffffff ||
        ("previewFailure" in value &&
          value.previewFailure !== "geometry_budget" &&
          value.previewFailure !== "geometry_unavailable") ||
        ("preview" in value &&
          (!(value.preview instanceof Blob) ||
            value.preview.type !== "model/gltf-binary" ||
            value.preview.size >
              (job.preview === "detail"
                ? MAX_RENDER_GLB_BYTES
                : 12 * 1024 * 1024)))
      )
        return false;
      return (
        "details" in value &&
        typeof value.details === "object" &&
        value.details !== null &&
        "dependencies" in value &&
        Array.isArray(value.dependencies) &&
        value.dependencies.length <= 200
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
    case "raster.disk-preview": {
      const result = value as Partial<DiskRasterPreview>;
      if (
        !(result.blob instanceof Blob) ||
        result.blob.type !== "image/png" ||
        result.blob.size <= 0 ||
        result.blob.size > MAX_DISK_RASTER_PREVIEW_BYTES ||
        typeof result.sourceBytes !== "number" ||
        !Number.isSafeInteger(result.sourceBytes) ||
        result.sourceBytes <= 0 ||
        result.sourceBytes > MAX_DISK_RASTER_BYTES ||
        (job.size !== null && job.size !== result.sourceBytes) ||
        typeof result.sourceWidth !== "number" ||
        typeof result.sourceHeight !== "number" ||
        !Number.isSafeInteger(result.sourceWidth) ||
        !Number.isSafeInteger(result.sourceHeight) ||
        result.sourceWidth < 1 ||
        result.sourceHeight < 1 ||
        result.sourceWidth > 16_384 ||
        result.sourceHeight > 16_384 ||
        result.sourceWidth * result.sourceHeight > 40_000_000 ||
        typeof result.frames !== "number" ||
        !Number.isSafeInteger(result.frames) ||
        result.frames < 1
      )
        return false;
      const target = reducedRasterSize(
        result.sourceWidth,
        result.sourceHeight,
        job.edge,
      );
      return (
        result.previewWidth === target.width &&
        result.previewHeight === target.height
      );
    }
    case "raster.inspect":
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
