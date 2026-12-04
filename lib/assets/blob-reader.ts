import { DOM_SCAN } from "./dom";
import { isLocalBlobUrl } from "./local";
import { MAX_ASSET_BYTES, MAX_MEDIA_BYTES } from "./resource";
import { processObservedResult, readObservedResource } from "./resource-reader";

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
  kind: "image" | "media" = "image",
  signal?: AbortSignal,
) {
  if (!isLocalBlobUrl(url) || !valid()) throw new Error("unavailable");
  const key = `__frillens_${crypto.randomUUID().replace(/-/g, "")}`;
  const literal = JSON.stringify(url);
  const script = `(() => {
    const key = "${key}";
    const url = ${literal};
    const observed = (${DOM_SCAN})[${JSON.stringify(kind === "media" ? "media" : "urls")}]
      .some((entry) => entry.url === url && entry.status !== "protected");
    if (!observed || new URL(url).origin !== location.origin) return { ok: false };
    const controller = new AbortController();
    const state = { controller, result: null };
    Object.defineProperty(window, key, { value: state, configurable: true });
    setTimeout(() => { controller.abort(); delete window.${key}; }, 12000);
    const read = (${readObservedResource.toString()});
    read(url, ${kind === "media" ? MAX_MEDIA_BYTES : MAX_ASSET_BYTES}, location.origin, false, controller.signal)
      .then(result => { state.result = result; });
    return { ok: true };
  })()`;
  try {
    const started = (await evaluate(script)) as { ok?: unknown } | null;
    if (!started?.ok) throw new Error("unavailable");
    for (let i = 0; i < 60 && valid(); i++) {
      const result = await evaluate(`window.${key}?.result ?? null`);
      if (!valid()) throw new Error("unavailable");
      if (result !== null && typeof result === "object") {
        return await processObservedResult(result, "unknown", kind, signal);
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error("unavailable");
  } finally {
    // A page-owned timer also removes the job if the DevTools panel is closed.
    void evaluate(
      `(() => { const state = window.${key}; state?.controller.abort(); delete window.${key}; return {}; })()`,
    ).catch(() => {});
  }
}
