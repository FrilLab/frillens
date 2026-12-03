import { MAX_GLB_INSPECTION_BYTES, MAX_GLB_JSON_BYTES } from "../wasm/glb";
import { base64Bytes } from "./base64";
import { BINARY_CHUNK_BYTES } from "./binary-source";

export interface GlbRangeSample {
  size: number;
  prefix: Uint8Array;
  headers: Uint8Array[];
  json: Uint8Array;
}

// This function is injected into the observed document's isolated world.
export async function fetchObservedGlbRange(
  url: string,
  origin: string,
  start: number,
  length: number,
  expectedTag: string | null,
) {
  const parsed = new URL(url);
  if (
    location.origin !== origin ||
    parsed.origin !== origin ||
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    !Number.isSafeInteger(start) ||
    start < 0 ||
    !Number.isSafeInteger(length) ||
    length < 1 ||
    length > 1024 * 1024
  )
    return null;
  const end = start + length - 1;
  const response = await fetch(url, {
    credentials: "omit",
    mode: "same-origin",
    redirect: "error",
    referrerPolicy: "no-referrer",
    cache: "no-store",
    signal: AbortSignal.timeout(7500),
    headers: {
      Range: `bytes=${start}-${end}`,
      ...(expectedTag ? { "If-Match": expectedTag } : {}),
    },
  });
  const tag = response.headers.get("etag");
  const type = response.headers
    .get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  const encoding = response.headers.get("content-encoding")?.toLowerCase();
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
    response.headers.get("content-range") ?? "",
  );
  const total = Number(range?.[3]);
  if (
    response.status !== 206 ||
    !range ||
    Number(range[1]) !== start ||
    Number(range[2]) !== end ||
    !Number.isSafeInteger(total) ||
    total <= end ||
    !tag ||
    !/^"[\x21\x23-\x7e]{1,126}"$/.test(tag) ||
    (expectedTag && tag !== expectedTag) ||
    (encoding && encoding !== "identity") ||
    (type !== "model/gltf-binary" && type !== "application/octet-stream") ||
    !response.body
  ) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(length);
  let used = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      if (part.value.length > length - used) return null;
      bytes.set(part.value, used);
      used += part.value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (used !== length) return null;
  let binary = "";
  for (let offset = 0; offset < length; offset += 8192)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return { tag, total, body: btoa(binary) };
}

type RangeReply = Awaited<ReturnType<typeof fetchObservedGlbRange>>;

export async function sampleGlbRanges(
  fetchRange: (
    start: number,
    length: number,
    tag: string | null,
  ) => Promise<RangeReply>,
  signal: AbortSignal,
): Promise<GlbRangeSample> {
  let tag: string | null = null;
  let size = 0;
  async function read(offset: number, length: number) {
    signal.throwIfAborted();
    const part = await fetchRange(offset, length, tag);
    signal.throwIfAborted();
    if (
      !part ||
      !/^"[\x21\x23-\x7e]{1,126}"$/.test(part.tag) ||
      !Number.isSafeInteger(part.total) ||
      part.total > MAX_GLB_INSPECTION_BYTES ||
      part.total < offset + length ||
      (tag && (part.tag !== tag || part.total !== size)) ||
      part.body.length > Math.ceil(length / 3) * 4
    )
      throw new Error("GLB range unavailable");
    tag = part.tag;
    size = part.total;
    const bytes = base64Bytes(part.body);
    if (bytes.length !== length) throw new Error("GLB short range");
    return bytes;
  }

  const prefix = await read(0, 12);
  const view = new DataView(prefix.buffer);
  if (
    view.getUint32(0, true) !== 0x46546c67 ||
    view.getUint32(4, true) !== 2 ||
    view.getUint32(8, true) !== size
  )
    throw new Error("GLB header");
  const headers: Uint8Array[] = [];
  let jsonLength = 0;
  for (let offset = 12; offset < size; ) {
    if (headers.length >= 32 || size - offset < 8)
      throw new Error("GLB layout budget");
    const header = await read(offset, 8);
    const length = new DataView(header.buffer).getUint32(0, true);
    if (offset === 12) jsonLength = length;
    headers.push(header);
    offset += 8 + length;
    if (offset > size || length % 4) throw new Error("GLB layout");
  }
  if (jsonLength === 0 || jsonLength > MAX_GLB_JSON_BYTES)
    throw new Error("GLB JSON budget");
  const json = new Uint8Array(jsonLength);
  for (let offset = 0; offset < jsonLength; offset += BINARY_CHUNK_BYTES)
    json.set(
      await read(
        20 + offset,
        Math.min(BINARY_CHUNK_BYTES, jsonLength - offset),
      ),
      offset,
    );
  return { size, prefix, headers, json };
}
