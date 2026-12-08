export const BINARY_CHUNK_BYTES = 1024 * 1024;
const ETAG_PATTERN = /^"[\x21\x23-\x7e]{1,126}"$/;
const CONTENT_RANGE_PATTERN = /^bytes (\d+)-(\d+)\/(\d+)$/;

export interface BinarySourceCapabilities {
  readonly range: boolean;
  readonly stream: boolean;
  readonly complete: boolean;
}

export interface BinaryRangeResult {
  readonly bytes: Uint8Array;
  readonly offset: number;
  readonly totalLength: number | null;
  readonly revision: string | null;
}

export interface BinarySource {
  readonly identity: string;
  readonly length: number | null;
  readonly revision: string | null;
  readonly capabilities: BinarySourceCapabilities;
  readPrefix(maxBytes: number, signal?: AbortSignal): Promise<Uint8Array>;
  readRange(
    offset: number,
    length: number,
    signal?: AbortSignal,
  ): Promise<BinaryRangeResult>;
  stream(
    signal: AbortSignal,
    maxTotalBytes?: number,
  ): AsyncGenerator<Uint8Array>;
  readComplete(maxBytes: number, signal?: AbortSignal): Promise<Uint8Array>;
}

export function isStrongEtag(
  value: string | null | undefined,
): value is string {
  return typeof value === "string" && ETAG_PATTERN.test(value.trim());
}

export function parseStrictContentRange(
  header: string | null,
  expectedStart: number,
  expectedEnd: number,
): { start: number; end: number; total: number } | null {
  if (!header) return null;
  const match = CONTENT_RANGE_PATTERN.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    start !== expectedStart ||
    end < start ||
    end > expectedEnd ||
    end >= total ||
    total <= 0
  ) {
    return null;
  }
  return { start, end, total };
}

export function blobSource(blob: Blob) {
  return {
    size: blob.size,
    async read(offset: number, length: number, signal?: AbortSignal) {
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > blob.size ||
        !Number.isSafeInteger(length) ||
        length < 0 ||
        length > BINARY_CHUNK_BYTES
      )
        throw new RangeError("binary read");
      signal?.throwIfAborted();
      const chunk = new Uint8Array(
        await blob.slice(offset, offset + length).arrayBuffer(),
      );
      signal?.throwIfAborted();
      return chunk;
    },
  };
}

export function blobBinarySource(
  blob: Blob,
  identity = `blob:${blob.size}:${blob.type}`,
): BinarySource {
  const revision = `blob:${blob.size}:${blob.type}`;
  return {
    identity,
    length: blob.size,
    revision,
    capabilities: { range: true, stream: true, complete: true },
    async readPrefix(maxBytes: number, signal?: AbortSignal) {
      if (
        !Number.isSafeInteger(maxBytes) ||
        maxBytes <= 0 ||
        maxBytes > BINARY_CHUNK_BYTES * 4
      ) {
        throw new RangeError("prefix limit");
      }
      signal?.throwIfAborted();
      const end = Math.min(blob.size, maxBytes);
      const bytes = new Uint8Array(await blob.slice(0, end).arrayBuffer());
      signal?.throwIfAborted();
      return bytes;
    },
    async readRange(offset: number, length: number, signal?: AbortSignal) {
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > blob.size ||
        !Number.isSafeInteger(length) ||
        length < 0 ||
        length > BINARY_CHUNK_BYTES
      ) {
        throw new RangeError("binary range");
      }
      signal?.throwIfAborted();
      const end = Math.min(blob.size, offset + length);
      const bytes = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
      signal?.throwIfAborted();
      return {
        bytes,
        offset,
        totalLength: blob.size,
        revision,
      };
    },
    async *stream(signal: AbortSignal, maxTotalBytes?: number) {
      let offset = 0;
      const limit =
        maxTotalBytes !== undefined
          ? Math.min(blob.size, maxTotalBytes)
          : blob.size;
      while (offset < limit) {
        signal.throwIfAborted();
        const len = Math.min(BINARY_CHUNK_BYTES, limit - offset);
        const chunk = new Uint8Array(
          await blob.slice(offset, offset + len).arrayBuffer(),
        );
        signal.throwIfAborted();
        if (chunk.byteLength === 0) break;
        offset += chunk.byteLength;
        yield chunk;
      }
    },
    async readComplete(maxBytes: number, signal?: AbortSignal) {
      if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
        throw new RangeError("complete limit");
      }
      if (blob.size > maxBytes) {
        throw new RangeError("source exceeds complete read limit");
      }
      signal?.throwIfAborted();
      const bytes = new Uint8Array(await blob.arrayBuffer());
      signal?.throwIfAborted();
      return bytes;
    },
  };
}

export interface HttpBinarySourceOptions {
  url: string;
  identity?: string;
  mode?: RequestMode;
  timeoutMs?: number;
  maxTotalBytes?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Bounded HTTP(S) binary source supporting Range, prefix, and sequential
 * streaming reads with strict entity/ETag consistency and safe 200-fallback
 * handling (never buffering an unbounded 200 response).
 */
export function httpBinarySource(
  options: HttpBinarySourceOptions,
): BinarySource {
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8000;
  const maxTotalBytes = options.maxTotalBytes ?? Number.MAX_SAFE_INTEGER;
  const mode = options.mode ?? "same-origin";
  let knownLength: number | null = null;
  let knownEtag: string | null = null;
  let rangeSupported = true;

  function makeSignal(signal?: AbortSignal) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) controller.abort();
    return {
      signal: controller.signal,
      cleanup: () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      },
    };
  }

  async function readBoundedBody(
    response: Response,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    if (!response.body) {
      throw new Error("response body unavailable");
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    const cancel = () => {
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      while (total < maxBytes) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        if (!(value instanceof Uint8Array)) continue;
        const remaining = maxBytes - total;
        if (value.byteLength > remaining) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      signal.removeEventListener("abort", cancel);
      cancel();
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }

  function assertIdentityEncoding(response: Response) {
    const encoding = response.headers.get("content-encoding")?.trim();
    if (encoding && encoding.toLowerCase() !== "identity") {
      throw new Error("encoded range response unsupported");
    }
  }

  return {
    identity: options.identity ?? `http:${options.url}`,
    get length() {
      return knownLength;
    },
    get revision() {
      return knownEtag;
    },
    get capabilities() {
      return {
        range: rangeSupported,
        stream: true,
        complete: knownLength !== null && knownLength <= maxTotalBytes,
      };
    },
    async readPrefix(maxBytes: number, signal?: AbortSignal) {
      if (
        !Number.isSafeInteger(maxBytes) ||
        maxBytes <= 0 ||
        maxBytes > BINARY_CHUNK_BYTES * 4
      ) {
        throw new RangeError("prefix limit");
      }
      const scoped = makeSignal(signal);
      try {
        const headers: Record<string, string> = {};
        if (rangeSupported) {
          headers.Range = `bytes=0-${maxBytes - 1}`;
        }
        const response = await fetchFn(options.url, {
          method: "GET",
          credentials: "omit",
          mode,
          redirect: "error",
          cache: "no-store",
          referrerPolicy: "no-referrer",
          headers,
          signal: scoped.signal,
        });
        if (response.type === "opaque" || response.type === "opaqueredirect") {
          throw new Error("opaque response");
        }
        const etag = response.headers.get("etag");
        if (isStrongEtag(etag)) {
          if (knownEtag && knownEtag !== etag.trim()) {
            throw new Error("source revision changed");
          }
          knownEtag = etag.trim();
        }
        if (response.status === 206) {
          assertIdentityEncoding(response);
          const parsed = parseStrictContentRange(
            response.headers.get("content-range"),
            0,
            maxBytes - 1,
          );
          if (!parsed || parsed.total > maxTotalBytes) {
            throw new Error("invalid content-range");
          }
          if (knownLength !== null && knownLength !== parsed.total) {
            throw new Error("source length changed");
          }
          knownLength = parsed.total;
          const expectedLen = parsed.end - parsed.start + 1;
          const bytes = await readBoundedBody(
            response,
            expectedLen,
            scoped.signal,
          );
          if (bytes.byteLength !== expectedLen) {
            throw new Error("truncated range response");
          }
          return bytes;
        }
        if (response.status === 200) {
          // Server ignored Range: never buffer full response; read bounded prefix and cancel.
          rangeSupported = false;
          const cl = response.headers.get("content-length");
          if (cl && /^\d+$/.test(cl.trim())) {
            const parsedLen = Number(cl.trim());
            if (Number.isSafeInteger(parsedLen) && parsedLen > 0) {
              knownLength = parsedLen;
            }
          }
          return await readBoundedBody(response, maxBytes, scoped.signal);
        }
        throw new Error(`unexpected http status ${response.status}`);
      } finally {
        scoped.cleanup();
      }
    },
    async readRange(offset: number, length: number, signal?: AbortSignal) {
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(length) ||
        length <= 0 ||
        length > BINARY_CHUNK_BYTES ||
        !Number.isSafeInteger(offset + length - 1)
      ) {
        throw new RangeError("binary range");
      }
      const end = offset + length - 1;
      const scoped = makeSignal(signal);
      try {
        const headers: Record<string, string> = {
          Range: `bytes=${offset}-${end}`,
        };
        if (knownEtag) {
          headers["If-Match"] = knownEtag;
        }
        const response = await fetchFn(options.url, {
          method: "GET",
          credentials: "omit",
          mode,
          redirect: "error",
          cache: "no-store",
          referrerPolicy: "no-referrer",
          headers,
          signal: scoped.signal,
        });
        if (response.status === 412) {
          throw new Error("source revision changed");
        }
        if (response.status === 200) {
          rangeSupported = false;
          await response.body?.cancel().catch(() => {});
          throw new Error("range unsupported by server");
        }
        if (response.status !== 206) {
          await response.body?.cancel().catch(() => {});
          throw new Error(`unexpected range status ${response.status}`);
        }
        assertIdentityEncoding(response);
        const etag = response.headers.get("etag");
        if (!isStrongEtag(etag)) {
          await response.body?.cancel().catch(() => {});
          throw new Error("missing strong etag for range");
        }
        const trimmedEtag = etag.trim();
        if (knownEtag && knownEtag !== trimmedEtag) {
          await response.body?.cancel().catch(() => {});
          throw new Error("source revision changed");
        }
        knownEtag = trimmedEtag;
        const parsed = parseStrictContentRange(
          response.headers.get("content-range"),
          offset,
          end,
        );
        if (!parsed || parsed.total > maxTotalBytes) {
          await response.body?.cancel().catch(() => {});
          throw new Error("invalid content-range");
        }
        if (knownLength !== null && knownLength !== parsed.total) {
          await response.body?.cancel().catch(() => {});
          throw new Error("source length changed");
        }
        knownLength = parsed.total;
        const expectedLen = parsed.end - parsed.start + 1;
        const bytes = await readBoundedBody(
          response,
          expectedLen + 1,
          scoped.signal,
        );
        if (bytes.byteLength !== expectedLen) {
          throw new Error("range byte count mismatch");
        }
        return {
          bytes,
          offset: parsed.start,
          totalLength: parsed.total,
          revision: knownEtag,
        };
      } finally {
        scoped.cleanup();
      }
    },
    async *stream(signal: AbortSignal, limitBytes = maxTotalBytes) {
      const response = await fetchFn(options.url, {
        method: "GET",
        credentials: "omit",
        mode,
        redirect: "error",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal,
      });
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`unexpected stream status ${response.status}`);
      }
      const etag = response.headers.get("etag");
      if (isStrongEtag(etag)) {
        if (knownEtag && knownEtag !== etag.trim()) {
          await response.body.cancel().catch(() => {});
          throw new Error("source revision changed");
        }
        knownEtag = etag.trim();
      }
      let total = 0;
      for await (const chunk of readStream(response.body, signal)) {
        if (!(chunk instanceof Uint8Array)) continue;
        let offset = 0;
        while (offset < chunk.byteLength) {
          const piece = chunk.subarray(
            offset,
            Math.min(chunk.byteLength, offset + BINARY_CHUNK_BYTES),
          );
          total += piece.byteLength;
          if (total > limitBytes) {
            throw new RangeError("stream exceeds byte limit");
          }
          yield piece;
          offset += piece.byteLength;
        }
      }
    },
    async readComplete(maxBytes: number, signal?: AbortSignal) {
      if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
        throw new RangeError("complete limit");
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      const scoped = makeSignal(signal);
      try {
        for await (const chunk of this.stream(scoped.signal, maxBytes)) {
          chunks.push(chunk);
          total += chunk.byteLength;
        }
      } finally {
        scoped.cleanup();
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return merged;
    },
  };
}

export async function* readStream<T>(
  stream: ReadableStream<T>,
  signal: AbortSignal,
) {
  const reader = stream.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return;
      yield value;
    }
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

export async function* streamChunks(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
) {
  for await (const value of readStream(stream, signal)) {
    if (!(value instanceof Uint8Array) || value.byteLength > BINARY_CHUNK_BYTES)
      throw new RangeError("binary chunk");
    yield value;
  }
}

export async function* blobChunks(blob: Blob, signal: AbortSignal) {
  const source = blobSource(blob);
  for (let offset = 0; offset < source.size; offset += BINARY_CHUNK_BYTES) {
    yield await source.read(offset, BINARY_CHUNK_BYTES, signal);
  }
}
