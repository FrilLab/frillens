import { readGlbMetadata } from "../wasm/glb";
import { allocateGlb, MAX_RENDER_GLB_BYTES } from "./glb-writer";
import {
  detailTextureLimit,
  MAX_RESIZED_IMAGE_PIXELS,
  modelRenderAdmission,
} from "./model";
import {
  collection,
  detectImagePayload,
  nonNegSafeInt,
  object,
} from "./model-container";
import { MAX_TEXTURE_BUFFER_BYTES } from "./resource";

const MIN_TEXTURE_EDGE = 256;

interface RenderImage {
  index: number;
  start: number;
  length: number;
  mime: string;
  width: number;
  height: number;
  /** Set once the image has been downsized. */
  encoded?: Blob;
}

const encodedSize = (image: RenderImage) => image.encoded?.size ?? image.length;

async function downsize(source: Blob, image: RenderImage, limit: number) {
  const scale = Math.min(1, limit / Math.max(image.width, image.height));
  const bitmap = await createImageBitmap(source, {
    resizeWidth: Math.max(1, Math.round(image.width * scale)),
    resizeHeight: Math.max(1, Math.round(image.height * scale)),
    resizeQuality: "high",
    premultiplyAlpha: "none",
    colorSpaceConversion: "none",
  });
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("Texture canvas unavailable");
    context.drawImage(bitmap, 0, 0);
    if (image.mime === "image/webp")
      return await canvas.convertToBlob({ type: "image/webp", quality: 0.9 });
    let opaque = image.mime === "image/jpeg";
    if (!opaque) {
      const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
      opaque = true;
      for (let at = 3; at < data.length; at += 4)
        if (data[at] !== 255) {
          opaque = false;
          break;
        }
    }
    return await canvas.convertToBlob(
      opaque ? { type: "image/jpeg", quality: 0.92 } : { type: "image/png" },
    );
  } finally {
    bitmap.close();
  }
}

/** Build a GLB that keeps the source geometry, materials and animations and
 * fits the existing render budgets. Only large textures lose resolution.
 * Returns null when the geometry itself does not fit.
 */
export async function prepareRenderGlb(
  file: Blob,
  signal: AbortSignal,
  progress?: (completed: number, total: number) => void,
): Promise<{ blob: Blob; texturesReduced: boolean } | null> {
  if (file.size <= MAX_RENDER_GLB_BYTES) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    signal.throwIfAborted();
    const admission = modelRenderAdmission(bytes, "glb");
    if (admission.allowed)
      return {
        blob: new Blob([bytes], { type: "model/gltf-binary" }),
        texturesReduced: admission.textureLimit !== undefined,
      };
    if (admission.reason !== "budget") return null;
  }
  const { jsonBytes, binOffset, binLength } = await readGlbMetadata(
    file,
    signal,
  );
  if (binOffset === null || binLength === null) return null;
  const model = object(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(jsonBytes)),
  );
  const buffers = collection(model.buffers);
  if (buffers.length !== 1 || object(buffers[0]).uri !== undefined) return null;
  const views = collection(model.bufferViews).map((view) => ({
    ...object(view),
  }));
  const definitions = collection(model.images).map((image) => ({
    ...object(image),
  }));

  // Meshopt views name their stored bytes in the extension object.
  const storage = views.map((view) => {
    const meshopt = object(view.extensions ?? {}).EXT_meshopt_compression;
    const target: Record<string, unknown> = meshopt
      ? { ...object(meshopt) }
      : view;
    if (meshopt)
      view.extensions = {
        ...object(view.extensions),
        EXT_meshopt_compression: target,
      };
    const start = nonNegSafeInt(target.byteOffset, 0);
    const length = nonNegSafeInt(target.byteLength);
    return { target, start, length, meshopt: Boolean(meshopt) };
  });
  if (
    storage.some(
      ({ target, start, length }) =>
        target.buffer !== 0 || start > binLength || length > binLength - start,
    )
  )
    return null;

  const images: RenderImage[] = [];
  for (const [index, image] of definitions.entries()) {
    const slot =
      typeof image.bufferView === "number"
        ? storage[image.bufferView]
        : undefined;
    if (!slot || slot.meshopt || slot.length > MAX_TEXTURE_BUFFER_BYTES)
      return null;
    const { start, length } = slot;
    const at = binOffset + start;
    const bytes = new Uint8Array(
      await file.slice(at, at + length).arrayBuffer(),
    );
    signal.throwIfAborted();
    const detected = detectImagePayload(bytes);
    if (!detected?.width || !detected.height) return null;
    images.push({
      index,
      start,
      length,
      mime: detected.mimeType,
      width: detected.width,
      height: detected.height,
    });
  }

  const imageViews = new Set(definitions.map((image) => image.bufferView));
  const ranges = storage
    .filter((_, index) => !imageViews.has(index))
    .map(({ start, length }) => ({ start, end: start + length, output: 0 }))
    .sort((a, b) => a.start - b.start);
  const merged: typeof ranges = [];
  let geometryBytes = 0;
  for (const range of ranges) {
    const previous = merged.at(-1);
    const start = range.start - (range.start % 4);
    if (previous && start <= previous.end)
      previous.end = Math.max(previous.end, range.end);
    else merged.push({ start, end: range.end, output: 0 });
  }
  for (const range of merged) {
    range.output = geometryBytes;
    geometryBytes += Math.ceil((range.end - range.start) / 4) * 4;
  }
  // Decoded meshopt views only declare a length inside the single buffer.
  const decodedBytes = views.reduce(
    (longest, view, index) =>
      storage[index]?.meshopt
        ? Math.max(longest, nonNegSafeInt(view.byteLength))
        : longest,
    0,
  );

  const imageBudget = Math.min(
    MAX_TEXTURE_BUFFER_BYTES,
    MAX_RENDER_GLB_BYTES -
      geometryBytes -
      jsonBytes.length * 2 -
      images.length * 4 -
      1024,
  );
  const total = () =>
    images.reduce((sum, image) => sum + encodedSize(image), 0);
  let limit = detailTextureLimit(images);
  if (imageBudget < 0 || !limit) return null;
  const resizable = images.filter(
    ({ mime, width, height }) =>
      ["image/png", "image/jpeg", "image/webp"].includes(mime) &&
      width * height <= MAX_RESIZED_IMAGE_PIXELS,
  );
  while (total() > imageBudget) {
    if (limit < MIN_TEXTURE_EDGE) return null;
    const edge: number = limit;
    // Shrink the heaviest textures first and stop as soon as the rest fits.
    const queue = resizable
      .filter(
        (image) => !image.encoded || Math.max(image.width, image.height) > edge,
      )
      .sort((a, b) => encodedSize(b) - encodedSize(a));
    for (const [position, image] of queue.entries()) {
      if (total() <= imageBudget) break;
      progress?.(position, queue.length);
      const at = binOffset + image.start;
      image.encoded = await downsize(
        image.encoded ?? file.slice(at, at + image.length, image.mime),
        image,
        edge,
      );
      signal.throwIfAborted();
    }
    limit /= 2;
  }

  let imageAt = geometryBytes;
  const payloads: { output: number; source: Blob }[] = [];
  for (const image of images) {
    const definition = definitions[image.index];
    const view = views[Number(definition?.bufferView)];
    if (!definition || !view) return null;
    const at = binOffset + image.start;
    const source = image.encoded ?? file.slice(at, at + image.length);
    if (image.encoded) definition.mimeType = image.encoded.type;
    // Shared image views get their own copy; both stay inside the budget.
    definition.bufferView = views.length;
    views.push({ buffer: 0, byteOffset: imageAt, byteLength: source.size });
    payloads.push({ output: imageAt, source });
    imageAt += Math.ceil(source.size / 4) * 4;
  }
  for (const [index, slot] of storage.entries()) {
    const view = views[index];
    if (!view) return null;
    if (imageViews.has(index)) {
      views[index] = { buffer: 0, byteOffset: 0, byteLength: 4 };
      continue;
    }
    const range = merged.find(
      ({ start, end }) => start <= slot.start && slot.start <= end,
    );
    if (!range) return null;
    slot.target.byteOffset = range.output + slot.start - range.start;
    if (slot.meshopt) {
      view.buffer = 0;
      view.byteOffset = 0;
    }
  }
  const binSize = Math.max(imageAt, decodedBytes, 4);
  const { bytes, bin } = allocateGlb(
    {
      ...model,
      buffers: [{ byteLength: binSize }],
      bufferViews: views,
      ...(definitions.length ? { images: definitions } : {}),
    },
    binSize,
    MAX_RENDER_GLB_BYTES,
  );
  for (const { start, end, output } of merged) {
    bin.set(
      new Uint8Array(
        await file.slice(binOffset + start, binOffset + end).arrayBuffer(),
      ),
      output,
    );
    signal.throwIfAborted();
  }
  for (const { output, source } of payloads) {
    bin.set(new Uint8Array(await source.arrayBuffer()), output);
    signal.throwIfAborted();
  }
  progress?.(1, 1);
  // The compact copy passes the same admission as any other source.
  const admission = modelRenderAdmission(bytes, "glb");
  return admission.allowed
    ? {
        blob: new Blob([bytes], { type: "model/gltf-binary" }),
        texturesReduced:
          admission.textureLimit !== undefined ||
          images.some(({ encoded }) => encoded),
      }
    : null;
}
