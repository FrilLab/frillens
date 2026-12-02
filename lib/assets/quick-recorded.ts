import {
  httpUrl,
  MAX_BODY_CHARS,
  parseResourceList,
  type ResourceRequest,
} from "../runtime/resource-bridge";
import { imageFormat } from "./local";
import { findRecordedResource, readRecordedBody } from "./recorded-resource";
import { MAX_ASSET_BYTES, networkImage } from "./resource";
import { SvgStageError } from "./svg/types";

function bounded<T>(
  work: (resolve: (value: T) => void) => void,
): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 3000);
    try {
      work((value) => {
        clearTimeout(timer);
        resolve(value);
      });
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

async function currentDocument(request: ResourceRequest) {
  if (chrome.devtools.inspectedWindow.tabId !== request.tabId) return false;
  const value = await bounded<unknown>((resolve) => {
    chrome.devtools.inspectedWindow.eval(
      "({ origin: location.origin, timeOrigin: performance.timeOrigin })",
      (result, exception) => resolve(exception ? null : result),
    );
  });
  if (typeof value !== "object" || value === null) return false;
  const info = value as Record<string, unknown>;
  return (
    info.origin === request.origin && info.timeOrigin === request.timeOrigin
  );
}

// Read the browser's existing records, never issue a network request here.
// The DevTools entrypoint is available even if its custom panel is not selected.
export async function provideRecordedResource(request: ResourceRequest) {
  if (!(await currentDocument(request))) return null;
  const har = await bounded<{ entries: unknown[] }>((resolve) => {
    chrome.devtools.network.getHAR(resolve);
  });
  const entries = Array.isArray(har?.entries) ? har.entries.slice(-5000) : [];
  const images = entries
    .map(networkImage)
    .filter(
      (image) =>
        image &&
        image.startedAt >= Math.floor(request.timeOrigin) - 50 &&
        imageFormat(
          image.format === "svg" ? "image/svg+xml" : `image/${image.format}`,
        ) &&
        (image.size === null || image.size <= MAX_ASSET_BYTES),
    )
    .flatMap((image) => (image ? [image] : []));
  if (request.action === "list") {
    if (!(await currentDocument(request))) return null;
    return parseResourceList(images.map((image) => image.url));
  }
  const url = httpUrl(request.url)?.href;
  if (!url) return null;
  const match = images
    .filter((image) => image.url === url)
    .sort((a, b) => b.startedAt - a.startedAt)[0];
  // An exact loaded resource is also eligible for an already observed DOM URL.
  let valid = true;
  const navigated = () => {
    valid = false;
  };
  chrome.devtools.network.onNavigated.addListener(navigated);
  try {
    if (!(await currentDocument(request)) || !valid) return null;
    let body: { content: string; encoding: string } | undefined;
    if (match) {
      try {
        body = await readRecordedBody(match.read, () => valid);
      } catch (error) {
        if (
          !(error instanceof SvgStageError) ||
          error.diagnostic.status !== "source_unavailable"
        ) {
          throw error;
        }
        // Missing HAR body: use the exact current-page resource if available.
      }
    }
    if (!body && valid) {
      const reader = await findRecordedResource(url, () => valid);
      body = await readRecordedBody(reader, () => valid);
    }
    if (!body || !valid || !(await currentDocument(request))) return null;
    const { content, encoding } = body;
    let encoded = content;
    if (encoding === "") {
      const bytes = new TextEncoder().encode(content);
      if (bytes.length > MAX_ASSET_BYTES) return null;
      let binary = "";
      for (let i = 0; i < bytes.length; i += 8192) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      }
      encoded = btoa(binary);
    } else if (encoding !== "base64") {
      return null;
    }
    if (encoded.length > MAX_BODY_CHARS) return null;
    const mime =
      match?.format === "svg"
        ? "image/svg+xml"
        : match
          ? `image/${match.format}`
          : "";
    return { body: encoded, mime };
  } catch {
    return null;
  } finally {
    chrome.devtools.network.onNavigated.removeListener(navigated);
  }
}
