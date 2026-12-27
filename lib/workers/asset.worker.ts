import { inspectBinaryDetails } from "../assets/binary-inspection";
import { blobChunks, readStream, streamChunks } from "../assets/binary-source";
import { validatedRasterBlob } from "../assets/dimensions";
import {
  type DependencyResolutionRequest,
  extractEmbeddedModelTextures,
  inspectModel,
  modelRenderAdmission,
  type RenderAdmission,
} from "../assets/model";
import { geometryPreviewFailure } from "../assets/model-preview-failure";
import type { ModelStage } from "../assets/model-progress";
import { MAX_DISK_RASTER_BYTES } from "../assets/raster-preview-policy";
import {
  MAX_MEDIA_BYTES,
  MAX_MODEL_BYTES,
  MAX_TEXTURE_BUFFER_BYTES,
} from "../assets/resource";
import { analyzeTexturePixels } from "../assets/semantic-classify";
import { SvgStageError } from "../assets/svg/types";
import { inspectTexture } from "../assets/texture";
import { MAX_BATCH_BYTES, MAX_BATCH_FILES } from "../assets/zip";
import { inspectFontCore } from "../wasm/font";
import { readGlbMetadata, verifySampledGlb } from "../wasm/glb";
import {
  decodeHdrStream,
  inspectHdrStream,
  inspectKtx2PrefixWasm,
  inspectRasterStream,
  type StreamRasterFormat,
} from "../wasm/raster";
import { writeArchive } from "./archive";
import {
  type ArchiveEntry,
  type ArchivePart,
  hasJobId,
  type Response,
} from "./protocol";

function isArchiveEntries(entries: unknown): entries is ArchiveEntry[] {
  if (
    !Array.isArray(entries) ||
    !entries.length ||
    entries.length > MAX_BATCH_FILES
  )
    return false;
  let total = 0;
  for (const entry of entries) {
    if (
      !entry ||
      typeof entry.name !== "string" ||
      entry.name.length > 110 ||
      !(entry.blob instanceof Blob)
    )
      return false;
    total += entry.blob.size;
  }
  return total <= MAX_BATCH_BYTES;
}

let active:
  | { id: number; session: number; controller: AbortController }
  | undefined;
const send = (message: Response, transfer?: Transferable[]) =>
  transfer?.length
    ? self.postMessage(message, { transfer })
    : self.postMessage(message);
self.addEventListener("message", async ({ data }: MessageEvent<unknown>) => {
  if (!hasJobId(data)) return;
  const { id, session } = data;
  if (data.kind === "cancel") {
    if (active?.id === id && active.session === session)
      active.controller.abort();
    return;
  }
  if (
    data.kind !== "run" ||
    active ||
    typeof data.job !== "object" ||
    data.job === null
  )
    return;
  const { job } = data;
  const controller = new AbortController();
  active = { id, session, controller };
  try {
    if ("operation" in job && job.operation === "archive.stream") {
      if (
        !("output" in job) ||
        !(job.output instanceof WritableStream) ||
        !("entries" in job) ||
        !(job.entries instanceof ReadableStream)
      ) {
        send({ id, session, kind: "error", code: "invalid" });
        return;
      }
      await writeArchive(
        readStream<ArchivePart>(job.entries, controller.signal),
        job.output,
        controller.signal,
        (completed, total) =>
          send({ id, session, kind: "progress", completed, total }),
        true,
      );
      send({ id, session, kind: "result", result: true });
      return;
    }
    if ("operation" in job && job.operation === "archive.write") {
      if (
        !("output" in job) ||
        !(job.output instanceof WritableStream) ||
        !("entries" in job) ||
        !isArchiveEntries(job.entries)
      ) {
        send({ id, session, kind: "error", code: "limit" });
        return;
      }
      await writeArchive(
        job.entries,
        job.output,
        controller.signal,
        (completed, total) =>
          send({ id, session, kind: "progress", completed, total }),
      );
      send({ id, session, kind: "result", result: true });
      return;
    }
    if ("operation" in job && job.operation === "model.stream") {
      if (
        !("stream" in job) ||
        !(job.stream instanceof ReadableStream) ||
        !("size" in job) ||
        (job.size !== null &&
          (typeof job.size !== "number" ||
            !Number.isSafeInteger(job.size) ||
            job.size < 20 ||
            job.size > 0xffffffff)) ||
        !("preview" in job) ||
        (job.preview !== false &&
          job.preview !== "card" &&
          job.preview !== "detail")
      ) {
        send({ id, session, kind: "error", code: "invalid" });
        return;
      }
      const { localGlbGeometry, withStagedGlb } = await import(
        "../assets/glb-staging"
      );
      const { inspectGlbFile } = await import("../assets/glb-file-inspection");
      const report =
        (stage: ModelStage) => (completed: number, total: number) => {
          if (completed <= total)
            send({ id, session, kind: "progress", completed, total, stage });
        };
      const detail = job.preview === "detail";
      const { signal } = controller;
      const result = await withStagedGlb(
        job.stream,
        signal,
        async (file) => {
          const details = await inspectGlbFile(file, signal, {
            complete: detail,
            progress: report("verify"),
          });
          const inspection = {
            details,
            dependencies: [],
            sourceBytes: file.size,
          };
          if (!job.preview || details.geometryPayload === "invalid")
            return inspection;
          if (detail) {
            const { prepareRenderGlb } = await import("../assets/glb-render");
            const render = await prepareRenderGlb(
              file,
              signal,
              report("prepare"),
            ).catch(() => null);
            signal.throwIfAborted();
            if (render)
              return {
                ...inspection,
                preview: render.blob,
                previewDetail: render.texturesReduced
                  ? ("textures_reduced" as const)
                  : ("full" as const),
              };
          }
          try {
            const preview = await localGlbGeometry(
              file,
              signal,
              detail ? report("prepare") : undefined,
            );
            signal.throwIfAborted();
            if (detail)
              return {
                ...inspection,
                preview,
                previewDetail: "geometry" as const,
              };
            if (details.validationCoverage !== "structural")
              return { ...inspection, preview };
            let thumbnailAdmission: RenderAdmission;
            try {
              thumbnailAdmission = modelRenderAdmission(
                new Uint8Array(await preview.arrayBuffer()),
                "glb",
                true,
              );
            } catch {
              thumbnailAdmission = { allowed: false, reason: "structure" };
            }
            return { ...inspection, preview, thumbnailAdmission };
          } catch (error) {
            signal.throwIfAborted();
            return {
              ...inspection,
              previewFailure: geometryPreviewFailure(error),
            };
          }
        },
        report("download"),
        job.size,
      );
      send({ id, session, kind: "result", result });
      return;
    }
    if (
      "operation" in job &&
      job.operation === "model.metadata.ranges" &&
      "sample" in job
    ) {
      const { jsonBytes, binLength } = await verifySampledGlb(
        job.sample as Parameters<typeof verifySampledGlb>[0],
        controller.signal,
      );
      const details = inspectModel(jsonBytes, "glb", undefined, binLength);
      send({
        id,
        session,
        kind: "result",
        result: { details, dependencies: [] },
      });
      return;
    }
    if ("operation" in job && job.operation === "raster.disk-preview") {
      if (
        !("stream" in job) ||
        !(job.stream instanceof ReadableStream) ||
        !("format" in job) ||
        !["png", "jpeg", "webp", "gif", "avif"].includes(String(job.format)) ||
        !("edge" in job) ||
        (job.edge !== 180 && job.edge !== 1024) ||
        !("size" in job) ||
        (job.size !== null &&
          (typeof job.size !== "number" ||
            !Number.isSafeInteger(job.size) ||
            job.size <= 0 ||
            job.size > MAX_DISK_RASTER_BYTES))
      ) {
        send({ id, session, kind: "error", code: "invalid" });
        return;
      }
      const { diskRasterPreview } = await import("./disk-raster-preview");
      const result = await diskRasterPreview(
        job.stream,
        job.format as StreamRasterFormat,
        job.size,
        job.edge,
        controller.signal,
      );
      send(
        controller.signal.aborted
          ? { id, session, kind: "cancelled" }
          : { id, session, kind: "result", result },
      );
      return;
    }
    if (
      "operation" in job &&
      job.operation === "raster.stream" &&
      "stream" in job &&
      job.stream instanceof ReadableStream &&
      "format" in job &&
      ["png", "jpeg", "webp", "gif", "avif"].includes(String(job.format))
    ) {
      const result = await inspectRasterStream(
        streamChunks(job.stream, controller.signal),
        job.format as StreamRasterFormat,
        controller.signal,
      );
      if (
        result.status === "valid" &&
        "size" in job &&
        typeof job.size === "number" &&
        job.size !== result.bytes
      )
        result.status = "incomplete";
      send(
        controller.signal.aborted
          ? { id, session, kind: "cancelled" }
          : { id, session, kind: "result", result },
      );
      return;
    }
    if (
      "operation" in job &&
      job.operation === "hdr.preview" &&
      "blob" in job &&
      job.blob instanceof Blob &&
      "targetWidth" in job &&
      "targetHeight" in job &&
      typeof job.targetWidth === "number" &&
      typeof job.targetHeight === "number" &&
      job.blob.size > 0
    ) {
      const result = await decodeHdrStream(
        blobChunks(job.blob, controller.signal),
        job.targetWidth,
        job.targetHeight,
        controller.signal,
      );
      if (!result) {
        send({ id, session, kind: "error", code: "unavailable" });
      } else if (controller.signal.aborted) {
        send({ id, session, kind: "cancelled" });
      } else if (result.status === "valid") {
        send(
          { id, session, kind: "result", result },
          result.pixels.byteLength > 0 ? [result.pixels.buffer] : undefined,
        );
      } else {
        send({
          id,
          session,
          kind: "error",
          code:
            result.status === "limit"
              ? "limit"
              : result.status === "unavailable"
                ? "unavailable"
                : "invalid",
        });
      }
      return;
    }
    if (
      "operation" in job &&
      job.operation === "texture.inspect" &&
      "blob" in job &&
      job.blob instanceof Blob &&
      "format" in job &&
      (job.format === "ktx2" || job.format === "hdr")
    ) {
      if (job.blob.size <= 0) {
        send({ id, session, kind: "error", code: "invalid" });
        return;
      }
      if (job.format === "hdr") {
        // Authoritative streaming Rust/WASM HDR validation and metadata extraction.
        const streamed = await inspectHdrStream(
          blobChunks(job.blob, controller.signal),
          controller.signal,
        );
        if (controller.signal.aborted) {
          send({ id, session, kind: "cancelled" });
          return;
        }
        if (!streamed) {
          send({ id, session, kind: "error", code: "unavailable" });
          return;
        }
        if (streamed.status === "limit") {
          send({ id, session, kind: "error", code: "limit" });
          return;
        }
        if (
          streamed.status === "invalid" ||
          streamed.width <= 0 ||
          streamed.height <= 0
        ) {
          send({ id, session, kind: "error", code: "invalid" });
          return;
        }
        const encoding = streamed.encoding || "32-bit_rle_rgbe";
        const validationStatus =
          streamed.status === "valid" ? "validated_payload" : "truncated";
        const warnings =
          validationStatus === "truncated"
            ? ["truncated_pixel_payload"]
            : undefined;
        send({
          id,
          session,
          kind: "result",
          result: {
            format: "hdr",
            ...(encoding === "32-bit_rle_rgbe"
              ? {
                  decodedBytes: streamed.width * streamed.height * 12,
                  colorSpace: "linear" as const,
                }
              : {}),
            width: streamed.width,
            height: streamed.height,
            depth: 1,
            levels: 1,
            layers: 1,
            faces: 1,
            encoding,
            validationStatus,
            ...(streamed.orientation
              ? { orientation: streamed.orientation }
              : {}),
            ...(warnings ? { warnings } : {}),
          },
        });
        return;
      }
      // KTX2: validate prefix via Rust/WASM first. Only buffer complete bytes
      // when within the in-memory texture buffer budget; larger KTX2 files
      // return bounded header-inspected metadata without full-file buffering.
      try {
        const prefixBytes = new Uint8Array(
          await job.blob.slice(0, Math.min(job.blob.size, 4096)).arrayBuffer(),
        );
        controller.signal.throwIfAborted();
        const wasmPrefix = await inspectKtx2PrefixWasm(
          prefixBytes,
          job.blob.size,
          controller.signal,
        );
        if (job.blob.size <= MAX_TEXTURE_BUFFER_BYTES) {
          const bytes = new Uint8Array(await job.blob.arrayBuffer());
          controller.signal.throwIfAborted();
          const { verifyKtx2Payload } = await import("../assets/ktx2-payload");
          const result = await verifyKtx2Payload(
            bytes,
            async (source, maxPixels) => {
              const { decodeBasis, loadBasis } = await import(
                "../rendering/basis-decoder"
              );
              const module = await loadBasis();
              controller.signal.throwIfAborted();
              // All mips, CPU RGBA32 only; no GPU or retained decoded output.
              decodeBasis(module, { kind: "basis", bytes: source, maxPixels });
            },
          );
          controller.signal.throwIfAborted();
          send({ id, session, kind: "result", result });
        } else if (
          wasmPrefix &&
          wasmPrefix.width > 0 &&
          wasmPrefix.height > 0
        ) {
          const result = inspectTexture(prefixBytes, "ktx2", false);
          send({
            id,
            session,
            kind: "result",
            result: { ...result, validationStatus: "header_only" },
          });
        } else {
          send({ id, session, kind: "error", code: "invalid" });
        }
      } catch (err) {
        send(
          controller.signal.aborted
            ? { id, session, kind: "cancelled" }
            : {
                id,
                session,
                kind: "error",
                code: err instanceof RangeError ? "limit" : "invalid",
              },
        );
      }
      return;
    }
    if (
      "operation" in job &&
      job.operation === "semantic.pixel-analyze" &&
      "pixels" in job &&
      job.pixels instanceof Uint8ClampedArray &&
      "width" in job &&
      "height" in job &&
      typeof job.width === "number" &&
      typeof job.height === "number"
    ) {
      const result = analyzeTexturePixels(job.pixels, job.width, job.height);
      send(
        result
          ? { id, session, kind: "result", result }
          : { id, session, kind: "error", code: "invalid" },
      );
      return;
    }
    if ("operation" in job && job.operation === "model.metadata") {
      if (!("blob" in job) || !(job.blob instanceof Blob)) {
        send({ id, session, kind: "error", code: "invalid" });
        return;
      }
      const { jsonBytes, binLength } = await readGlbMetadata(
        job.blob,
        controller.signal,
      );
      const details = inspectModel(jsonBytes, "glb", undefined, binLength);
      send({
        id,
        session,
        kind: "result",
        result: { details, dependencies: [] },
      });
      return;
    }
    if (!("blob" in job) || !(job.blob instanceof Blob) || job.blob.size <= 0) {
      send({ id, session, kind: "error", code: "invalid" });
      return;
    }
    const blob = job.blob;
    if ("operation" in job && job.operation === "font.inspect") {
      if (
        !("format" in job) ||
        !["ttf", "otf", "woff", "woff2"].includes(String(job.format))
      ) {
        send({ id, session, kind: "error", code: "invalid" });
        return;
      }
      if (blob.size > MAX_MODEL_BYTES) {
        send({ id, session, kind: "error", code: "limit" });
        return;
      }
      const result = await inspectFontCore(
        new Uint8Array(await blob.arrayBuffer()),
      );
      if (!result || result.format !== job.format)
        send({ id, session, kind: "error", code: "invalid" });
      else send({ id, session, kind: "result", result });
      return;
    }

    if (
      "operation" in job &&
      job.operation === "model.render-admission" &&
      "format" in job &&
      (job.format === "glb" || job.format === "gltf")
    ) {
      // Bound single ArrayBuffer allocation before complete-buffer parsing.
      // Large website GLB thumbnails use selective Range geometry-only GLBs.
      const maxBuffer =
        job.format === "glb" ? MAX_MEDIA_BYTES : MAX_MODEL_BYTES;
      const result =
        blob.size > maxBuffer
          ? ({ allowed: false, reason: "budget" } as const)
          : modelRenderAdmission(
              new Uint8Array(await blob.arrayBuffer()),
              job.format,
              "thumbnail" in job && job.thumbnail === true,
            );
      send({ id, session, kind: "result", result });
      return;
    }

    if (
      "operation" in job &&
      job.operation === "model.texture" &&
      "format" in job &&
      "imageIndex" in job &&
      (job.format === "glb" || job.format === "gltf") &&
      typeof job.imageIndex === "number" &&
      Number.isSafeInteger(job.imageIndex) &&
      job.imageIndex >= 0 &&
      job.imageIndex < 64
    ) {
      if (job.format === "glb" && blob.size > MAX_MODEL_BYTES) {
        // Selective slice extraction for large GLBs: read only JSON (<= 2 MiB)
        // and the single requested image bufferView (<= 16 MiB).
        const { jsonBytes } = await readGlbMetadata(blob, controller.signal);
        const parsed = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(jsonBytes),
        ) as {
          images?: Array<{ bufferView?: number; mimeType?: string }>;
          bufferViews?: Array<{
            buffer?: number;
            byteOffset?: number;
            byteLength?: number;
          }>;
        };
        const img = parsed.images?.[job.imageIndex];
        const bv =
          typeof img?.bufferView === "number"
            ? parsed.bufferViews?.[img.bufferView]
            : undefined;
        const byteOffset = bv?.byteOffset ?? 0;
        const byteLength = bv?.byteLength ?? 0;
        const binStart = 20 + jsonBytes.length + 8;
        if (
          bv?.buffer !== 0 ||
          byteLength <= 0 ||
          byteLength > MAX_TEXTURE_BUFFER_BYTES ||
          binStart + byteOffset + byteLength > blob.size
        ) {
          send({ id, session, kind: "error", code: "limit" });
          return;
        }
        const slice = new Uint8Array(
          await blob
            .slice(binStart + byteOffset, binStart + byteOffset + byteLength)
            .arrayBuffer(),
        );
        controller.signal.throwIfAborted();
        const mime = img?.mimeType ?? "";
        const result =
          mime === "image/ktx2"
            ? (() => {
                inspectTexture(slice, "ktx2", false);
                return new Blob([slice], { type: "image/ktx2" });
              })()
            : mime === "image/png" ||
                mime === "image/jpeg" ||
                mime === "image/webp"
              ? validatedRasterBlob(
                  slice,
                  mime.slice(6) as "png" | "jpeg" | "webp",
                )
              : null;
        if (!result) throw new Error("unsupported embedded texture");
        send({ id, session, kind: "result", result });
        return;
      }
      if (blob.size > MAX_MODEL_BYTES) {
        send({ id, session, kind: "error", code: "limit" });
        return;
      }
      const [texture] = extractEmbeddedModelTextures(
        new Uint8Array(await blob.arrayBuffer()),
        job.format,
        job.imageIndex,
      );
      if (
        !texture ||
        (texture.format !== "png" &&
          texture.format !== "jpeg" &&
          texture.format !== "webp" &&
          texture.format !== "ktx2")
      )
        throw new Error("unsupported embedded texture");
      controller.signal.throwIfAborted();
      const result =
        texture.format === "ktx2"
          ? (() => {
              inspectTexture(texture.bytes, "ktx2", false);
              return new Blob([texture.bytes], { type: "image/ktx2" });
            })()
          : validatedRasterBlob(texture.bytes, texture.format);
      send({ id, session, kind: "result", result });
      return;
    }
    if (
      "operation" in job &&
      job.operation === "model.inspect" &&
      "format" in job &&
      (job.format === "glb" || job.format === "gltf")
    ) {
      if (job.format === "glb" && blob.size > MAX_MODEL_BYTES) {
        const { jsonBytes, binLength } = await readGlbMetadata(
          blob,
          controller.signal,
        );
        const details = inspectModel(jsonBytes, "glb", undefined, binLength);
        send({
          id,
          session,
          kind: "result",
          result: { details, dependencies: [] },
        });
        return;
      }
      if (blob.size > MAX_MODEL_BYTES) {
        send({ id, session, kind: "error", code: "limit" });
        return;
      }
      let glb: Awaited<ReturnType<typeof readGlbMetadata>> | undefined;
      if (job.format === "glb") {
        if (blob.size < 20) {
          send({ id, session, kind: "error", code: "invalid" });
          return;
        }
        try {
          glb = await readGlbMetadata(blob, controller.signal);
        } catch (error) {
          // These are the Rust layout validator's explicit input errors.
          // Worker initialization, memory limits and cancellation stay distinct.
          if (error !== "invalid GLB header" && error !== "invalid GLB chunk")
            throw error;
          send({ id, session, kind: "error", code: "invalid" });
          return;
        }
      }
      const dependencies: DependencyResolutionRequest[] = [];
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let thumbnailAdmission: RenderAdmission | undefined;
      let details: ReturnType<typeof inspectModel>;
      try {
        details = inspectModel(bytes, job.format, {
          ...("thumbnail" in job && job.thumbnail === true
            ? {
                onThumbnailAdmission: (admission: RenderAdmission) => {
                  thumbnailAdmission = admission;
                },
              }
            : {}),
          resolveDependency: (request) => {
            dependencies.push(request);
            return { status: "missing", matchedAsset: null };
          },
        });
      } catch (error) {
        if (error instanceof RangeError) {
          send({ id, session, kind: "error", code: "limit" });
          return;
        }
        if (
          error instanceof Error &&
          error.message === "unsupported glTF version"
        )
          throw error;
        send({ id, session, kind: "error", code: "invalid" });
        return;
      }
      if (glb) {
        const { jsonBytes, binOffset, binLength } = glb;
        const { inspectGlbGeometryPayload } = await import(
          "../assets/glb-payload"
        );
        const model = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(jsonBytes),
        ) as Record<string, unknown>;
        const geometryPayload = await inspectGlbGeometryPayload(
          blob,
          model,
          binOffset,
          binLength,
          controller.signal,
        );
        if (geometryPayload === "invalid") {
          send({ id, session, kind: "error", code: "invalid" });
          return;
        }
        details.geometryPayload = geometryPayload;
        if (geometryPayload === "checked")
          details.checksPerformed.push(
            "Embedded primitive positions and index values (bounded WASM scan)",
          );
      }
      controller.signal.throwIfAborted();
      send({
        id,
        session,
        kind: "result",
        result: {
          details,
          dependencies,
          ...(thumbnailAdmission ? { thumbnailAdmission } : {}),
        },
      });
      return;
    }
    if ("operation" in job && job.operation === "raster.inspect") {
      const result = await inspectBinaryDetails(job.blob, controller.signal);
      send(
        controller.signal.aborted
          ? { id, session, kind: "cancelled" }
          : { id, session, kind: "result", result },
      );
    } else {
      send({ id, session, kind: "error", code: "unavailable" });
    }
  } catch (error) {
    send(
      controller.signal.aborted
        ? { id, session, kind: "cancelled" }
        : {
            id,
            session,
            kind: "error",
            code: error instanceof SvgStageError ? "invalid" : "unavailable",
          },
    );
  } finally {
    active = undefined;
  }
});
