import { MAX_GLB_INSPECTION_BYTES, MAX_GLB_JSON_BYTES } from "../wasm/glb";
import { base64Bytes } from "./base64";
import { BINARY_CHUNK_BYTES } from "./binary-source";

export interface GlbRangeSample {
  size: number;
  prefix: Uint8Array;
  headers: Uint8Array[];
  json: Uint8Array;
  prefixOnly?: true;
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

// Serialized into the same isolated document as the range reader. The
// remainder is cancelled as soon as the bounded JSON chunk is available.
export async function fetchObservedGlbPrefix(
  url: string,
  origin: string,
  maxBytes: number,
  maxJson: number,
) {
  const parsed = new URL(url);
  if (
    location.origin !== origin ||
    parsed.origin !== origin ||
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password
  )
    return null;
  const response = await fetch(url, {
    credentials: "omit",
    mode: "same-origin",
    redirect: "error",
    referrerPolicy: "no-referrer",
    cache: "no-store",
    signal: AbortSignal.timeout(7500),
  });
  const type = response.headers
    .get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  const encoding = response.headers.get("content-encoding")?.toLowerCase();
  const declared = response.headers.get("content-length");
  if (
    response.status !== 200 ||
    (type !== "model/gltf-binary" && type !== "application/octet-stream") ||
    (encoding && encoding !== "identity") ||
    (declared !== null && !/^\d+$/.test(declared)) ||
    !response.body
  ) {
    await response.body?.cancel().catch(() => {});
    return null;
  }

  const reader = response.body.getReader({ mode: "byob" });
  async function read(count: number) {
    const bytes = new Uint8Array(count);
    let used = 0;
    while (used < count) {
      const part = await reader.read(
        new Uint8Array(Math.min(count - used, 1024 * 1024)),
      );
      if (part.done || !part.value?.length) return null;
      bytes.set(part.value, used);
      used += part.value.length;
    }
    return bytes;
  }
  function encode(bytes: Uint8Array) {
    let binary = "";
    for (let start = 0; start < bytes.length; start += 8192)
      binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
    return btoa(binary);
  }
  try {
    const lead = await read(20);
    if (!lead) return null;
    const view = new DataView(lead.buffer);
    const size = view.getUint32(8, true);
    const length = view.getUint32(12, true);
    if (
      view.getUint32(0, true) !== 0x46546c67 ||
      view.getUint32(4, true) !== 2 ||
      view.getUint32(16, true) !== 0x4e4f534a ||
      size > maxBytes ||
      (declared !== null && Number(declared) !== size) ||
      length === 0 ||
      length % 4 ||
      length > maxJson ||
      length > size - 20
    )
      return null;
    const json = await read(length);
    if (!json) return null;
    return {
      size,
      prefix: encode(lead.subarray(0, 12)),
      header: encode(lead.subarray(12)),
      json: encode(json),
    };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function parseGlbPrefix(
  reply: Awaited<ReturnType<typeof fetchObservedGlbPrefix>>,
): GlbRangeSample {
  if (
    !reply ||
    typeof reply.prefix !== "string" ||
    reply.prefix.length !== 16 ||
    typeof reply.header !== "string" ||
    reply.header.length !== 12 ||
    typeof reply.json !== "string" ||
    reply.json.length > Math.ceil(MAX_GLB_JSON_BYTES / 3) * 4
  )
    throw new Error("GLB prefix unavailable");
  return {
    size: reply.size,
    prefix: base64Bytes(reply.prefix),
    headers: [base64Bytes(reply.header)],
    json: base64Bytes(reply.json),
    prefixOnly: true,
  };
}
