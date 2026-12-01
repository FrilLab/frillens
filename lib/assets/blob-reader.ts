import {
  decodeAssetBytes,
  sniffImageFormat,
  validatedImageBlob,
} from "./content";
import { DOM_SCAN } from "./dom";
import { imageFormat, isLocalBlobUrl } from "./local";
import { MAX_ASSET_BYTES } from "./resource";
import { SvgStageError } from "./svg/types";

// DevTools eval returns JSON, not promises. A short-lived page-local job is
// polled only for a selected, observed, same-origin Blob URL.
function evaluate(expression: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), 3000);
    chrome.devtools.inspectedWindow.eval(
      expression,
      (result: unknown, error: unknown) => {
        clearTimeout(timer);
        if (error) reject(new Error("unavailable"));
        else resolve(result);
      },
    );
  });
}

export async function readLocalBlob(
  url: string,
  valid: () => boolean,
): Promise<Blob> {
  if (!isLocalBlobUrl(url) || !valid()) throw new Error("unavailable");
  const key = JSON.stringify(`__frillens_${crypto.randomUUID()}`);
  const literal = JSON.stringify(url);
  const script = String.raw`(() => {
    const key = ${key};
    const url = ${literal};
    const observed = (${DOM_SCAN}).urls.some((entry) => entry.url === url);
    if (!observed || new URL(url).origin !== location.origin) return { ok: false };
    const controller = new AbortController();
    const state = { controller, result: null };
    Object.defineProperty(window, key, { value: state, configurable: true });
    setTimeout(() => { controller.abort(); delete window[key]; }, 12000);
    (async () => {
      try {
        const response = await fetch(url, { credentials: "omit", signal: controller.signal });
        if (!response.ok || !response.body) throw new Error();
        const mime = response.headers.get("content-type") || "";
        const allowedMime =
          mime === "" ||
          /^image\/(?:png|jpeg|webp|avif|gif|svg\+xml|svg)(?:;|$)/i.test(mime) ||
          /^(?:text\/plain|application\/xml|text\/xml|application\/octet-stream)(?:;|$)/i.test(mime);
        if (!allowedMime) {
          state.result = { failed: true, reason: "mime" };
          return;
        }
        const reader = response.body.getReader();
        let size = 0;
        const chunks = [];
        try {
          while (true) {
            const part = await reader.read();
            if (part.done) break;
            size += part.value.length;
            if (size > ${MAX_ASSET_BYTES}) {
              state.result = { failed: true, reason: "oversize" };
              return;
            }
            chunks.push(part.value);
          }
        } finally { await reader.cancel().catch(() => {}); }
        let binary = "";
        for (const chunk of chunks) {
          for (let i = 0; i < chunk.length; i += 8192) {
            binary += String.fromCharCode(...chunk.subarray(i, i + 8192));
          }
        }
        state.result = { mime, body: btoa(binary) };
      } catch { state.result = { failed: true }; }
    })();
    return { ok: true };
  })()`;
  try {
    const started = (await evaluate(script)) as { ok?: unknown } | null;
    if (!started?.ok) throw new Error("unavailable");
    for (let i = 0; i < 60 && valid(); i++) {
      const result = await evaluate(`window[${key}]?.result ?? null`);
      if (!valid()) throw new Error("unavailable");
      if (result !== null && typeof result === "object") {
        const { mime, body, reason } = result as Record<string, unknown>;
        if (reason === "oversize") {
          throw new SvgStageError(
            "oversize",
            "response_availability",
            "size_limit_exceeded",
            "blob_oversize",
          );
        }
        if (reason === "mime") {
          throw new SvgStageError(
            "unsupported",
            "mime_classification",
            "invalid_svg",
            "unsupported_blob_mime",
          );
        }
        if (typeof body !== "string") throw new Error("unavailable");
        const compact = body.replace(/\s+/g, "");
        if (compact.length > Math.ceil(MAX_ASSET_BYTES / 3) * 4) {
          throw new SvgStageError(
            "oversize",
            "decoding",
            "size_limit_exceeded",
            "base64_oversize",
          );
        }
        const rawBinary = atob(compact);
        const bytes = Uint8Array.from(rawBinary, (c) => c.charCodeAt(0));
        const fmt =
          (typeof mime === "string" ? imageFormat(mime) : null) ??
          sniffImageFormat(bytes);
        if (!fmt) {
          throw new SvgStageError(
            "unsupported",
            "mime_classification",
            "invalid_svg",
            "unrecognized_blob_format",
          );
        }
        return validatedImageBlob(decodeAssetBytes(body, "base64", fmt), fmt);
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error("unavailable");
  } finally {
    // A page-owned timer also removes the job if the DevTools panel is closed.
    void evaluate(
      `(() => { const state = window[${key}]; state?.controller.abort(); delete window[${key}]; return {}; })()`,
    ).catch(() => {});
  }
}
