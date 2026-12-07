import { inspectShaderJob } from "#profile-shader";
import { inspectBinaryDetails } from "../assets/binary-inspection";
import { readStream, streamChunks } from "../assets/binary-source";
import { validatedRasterBlob } from "../assets/dimensions";
import { assertMediaStructure, isMediaFile } from "../assets/media";
import {
  type DependencyResolutionRequest,
  extractEmbeddedModelTextures,
  inspectModel,
  modelRenderAdmission,
} from "../assets/model";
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
import { glbHeaders, readGlbMetadata, verifySampledGlb } from "../wasm/glb";
import { blobChunks, inspectMediaContainer } from "../wasm/iso";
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
    if ("operation" in job && job.operation === "media.stream") {
      if (
        !("stream" in job) ||
        !(job.stream instanceof ReadableStream) ||
        !("format" in job) ||
        !["mp4", "mov", "m4a", "wav", "mp3"].includes(String(job.format)) ||
        !("size" in job) ||
        !(
          job.size === null ||
          (typeof job.size === "number" &&
            Number.isSafeInteger(job.size) &&
            job.size >= 0)
        )
      ) {
        send({ id, session, kind: "error", code: "limit" });
        return;
      }
      let lastReport = -Infinity;
      const size = job.size;
      const result = await inspectMediaContainer(
        streamChunks(job.stream, controller.signal),
        job.format as Parameters<typeof inspectMediaContainer>[1],
        controller.signal,
        (completed) => {
          if (performance.now() - lastReport < 100) return;
          lastReport = performance.now();
          send({
            id,
            session,
            kind: "progress",
            completed,
            total: Math.max(completed, size ?? completed),
          });
        },
      );
      send({
        id,
        session,
        kind: "result",
        result: {
          scope: "container",
          ...result,
          status:
            result.status === "valid" && size !== null && size !== result.bytes
              ? "incomplete"
              : result.status,
        },
      });
      return;
    }
    if (
      inspectShaderJob &&
      "operation" in job &&
      job.operation === "shader.inspect"
    ) {
      const result = inspectShaderJob(job);
      send(
        result
          ? { id, session, kind: "result", result }
          : { id, session, kind: "error", code: "invalid" },
      );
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
          const result = inspectTexture(bytes, "ktx2");
          send({ id, session, kind: "result", result });
        } else if (
          wasmPrefix &&
          wasmPrefix.width > 0 &&
          wasmPrefix.height > 0
        ) {
          const result = inspectTexture(prefixBytes, "ktx2", false);
          send({ id, session, kind: "result", result });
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
      if (job.format === "glb") await glbHeaders(blob, controller.signal);
      const dependencies: DependencyResolutionRequest[] = [];
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const details = inspectModel(bytes, job.format, {
        resolveDependency: (request) => {
          dependencies.push(request);
          return { status: "missing", matchedAsset: null };
        },
      });
      send({ id, session, kind: "result", result: { details, dependencies } });
      return;
    }
    if ("operation" in job && job.operation === "media.inspect") {
      const result = await inspectBinaryDetails(job.blob, controller.signal);
      send(
        controller.signal.aborted
          ? { id, session, kind: "cancelled" }
          : { id, session, kind: "result", result },
      );
    } else if (
      "operation" in job &&
      job.operation === "media.validate" &&
      "format" in job &&
      typeof job.format === "string" &&
      isMediaFile(job.format as Parameters<typeof isMediaFile>[0])
    ) {
      if (
        job.format === "mp4" ||
        job.format === "mov" ||
        job.format === "m4a" ||
        job.format === "wav" ||
        job.format === "mp3"
      ) {
        let lastReport = -Infinity;
        const result = await inspectMediaContainer(
          blobChunks(blob, controller.signal),
          job.format as Parameters<typeof inspectMediaContainer>[1],
          controller.signal,
          (completed) => {
            if (performance.now() - lastReport < 100) return;
            lastReport = performance.now();
            send({
              id,
              session,
              kind: "progress",
              completed,
              total: blob.size,
            });
          },
        );
        if (result.status === "valid") {
          send({ id, session, kind: "result", result: true });
          return;
        }
        send({
          id,
          session,
          kind: "error",
          code:
            result.status === "unavailable" || result.status === "limit"
              ? result.status
              : "invalid",
        });
        return;
      }
      if (job.blob.size > MAX_MEDIA_BYTES) {
        send({ id, session, kind: "error", code: "limit" });
        return;
      }
      const bytes = new Uint8Array(await job.blob.arrayBuffer());
      controller.signal.throwIfAborted();
      assertMediaStructure(
        bytes,
        job.format as Parameters<typeof assertMediaStructure>[1],
      );
      send({ id, session, kind: "result", result: true });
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
