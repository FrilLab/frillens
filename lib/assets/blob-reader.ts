import { decodeAssetBytes, validatedImageBlob } from "./content";
import { DOM_SCAN } from "./dom";
import { imageFormat, isLocalBlobUrl } from "./local";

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
        if (!/^image\/(png|jpeg|webp|avif|gif|svg\+xml)(?:;|$)/i.test(mime)) throw new Error();
        const reader = response.body.getReader();
        let size = 0;
        const chunks = [];
        try {
          while (true) {
            const part = await reader.read();
            if (part.done) break;
            size += part.value.length;
            if (size > 5242880) throw new Error();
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
        const { mime, body } = result as Record<string, unknown>;
        const format = typeof mime === "string" ? imageFormat(mime) : null;
        if (!format || typeof body !== "string") throw new Error("unsupported");
        return validatedImageBlob(
          decodeAssetBytes(body, "base64", format),
          format,
        );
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
