// Executed in the inspected document's isolated world. Keep this function
// self-contained and call it only for session-owned, observed URLs.
export async function observedResourceChunk(
  token: string,
  action: "open" | "read" | "close",
  url: string,
  origin: string,
  expectedMime: string | null,
  limit: number,
  allowExternalGlb = false,
) {
  type Job = {
    token: string;
    reader?: ReadableStreamBYOBReader;
    timer?: ReturnType<typeof setTimeout>;
    read: boolean;
    close: () => void;
  };
  const isolated = globalThis as typeof globalThis & {
    __frillensMediaRead?: Job;
  };
  if (location.origin !== origin) return { reason: "document_changed" };
  const previous = isolated.__frillensMediaRead;
  if (action === "close") {
    if (previous?.token === token) previous.close();
    return {};
  }
  if (action === "open") {
    if (previous) return { reason: "busy" };
    const parsed = new URL(url);
    if (
      (parsed.origin !== origin &&
        (!allowExternalGlb ||
          expectedMime !== "model/gltf-binary" ||
          !["http:", "https:"].includes(parsed.protocol))) ||
      parsed.username ||
      parsed.password ||
      !["http:", "https:", "blob:"].includes(parsed.protocol)
    )
      return { reason: "origin_not_allowed" };
    const controller = new AbortController();
    const state: Job = {
      token,
      read: false,
      close: () => {
        controller.abort();
        clearTimeout(state.timer);
        removeEventListener("pagehide", state.close);
        if (isolated.__frillensMediaRead === state)
          delete isolated.__frillensMediaRead;
      },
    };
    state.timer = setTimeout(state.close, 120_000);
    addEventListener("pagehide", state.close, { once: true });
    isolated.__frillensMediaRead = state;
    try {
      const response = await fetch(parsed.href, {
        mode: parsed.origin === origin ? "same-origin" : "cors",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
      });
      const reject = (reason: string) => {
        state.close();
        return { reason };
      };
      if (response.status !== 200 || response.headers.has("content-range")) {
        return reject(
          [401, 403, 404, 410, 451].includes(response.status)
            ? "restricted"
            : "incomplete",
        );
      }
      const mime = response.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase();
      const canonical =
        mime === "audio/mp3"
          ? "audio/mpeg"
          : mime === "audio/x-wav" || mime === "audio/wave"
            ? "audio/wav"
            : mime === "audio/x-m4a"
              ? "audio/mp4"
              : mime;
      if (expectedMime === null) {
        if (
          parsed.protocol !== "blob:" ||
          !canonical ||
          ![
            "video/mp4",
            "video/quicktime",
            "audio/mp4",
            "audio/wav",
            "audio/mpeg",
          ].includes(canonical)
        )
          return reject("unavailable");
      } else if (
        canonical !== expectedMime &&
        !(
          expectedMime === "model/gltf-binary" &&
          canonical === "application/octet-stream"
        )
      )
        return reject("mime");
      const declared = response.headers.get("content-length");
      const encoding = response.headers.get("content-encoding");
      const size =
        declared && (!encoding || encoding.toLowerCase() === "identity")
          ? Number(declared)
          : null;
      if (
        size !== null &&
        (!Number.isSafeInteger(size) || size < 0 || size > limit)
      )
        return reject("limit");
      if (!response.body) return reject("incomplete");
      state.reader = response.body.getReader({ mode: "byob" });
      return { size, mime };
    } catch {
      state.close();
      return { reason: "unavailable" };
    }
  }
  const state = previous;
  if (!state?.reader || state.token !== token || state.read)
    return { reason: "unavailable" };
  state.read = true;
  // An abandoned stream closes itself; one that is still read stays open.
  clearTimeout(state.timer);
  state.timer = setTimeout(state.close, 120_000);
  const started = performance.now();
  try {
    let bytes = new Uint8Array(1024 * 1024);
    let used = 0;
    let done = false;
    while (used < bytes.length && !done) {
      const part = await state.reader.read(bytes.subarray(used));
      done = part.done;
      if (!part.value) break;
      bytes = new Uint8Array(part.value.buffer);
      used += part.value.byteLength;
      // Report a slow transfer in smaller steps instead of looking stalled.
      if (used && performance.now() - started > 500) break;
    }
    const chunk = bytes.subarray(0, used) as Uint8Array & {
      toBase64?: () => string;
    };
    if (chunk.toBase64) {
      const body = chunk.toBase64();
      if (done) state.close();
      return { body, done };
    }
    let binary = "";
    for (let offset = 0; offset < used; offset += 8192) {
      binary += String.fromCharCode(
        ...bytes.subarray(offset, Math.min(used, offset + 8192)),
      );
    }
    if (done) state.close();
    return { body: btoa(binary), done };
  } catch {
    state.close();
    return { reason: "incomplete" };
  } finally {
    state.read = false;
  }
}
