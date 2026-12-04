import type { ResourceRequest } from "../../types/recorded-resource";
import { httpUrl } from "../runtime/http-url";
import {
  MAX_BODY_CHARS,
  MAX_MEDIA_BODY_CHARS,
} from "../runtime/resource-bridge";
import { parseResourceMetadataList } from "../runtime/resource-metadata";
import { imageFormat } from "./local";
import { isMediaCategory, isMediaFile } from "./media";
import { readRecordedBody, readRecordedImage } from "./recorded-resource";
import {
  MAX_ASSET_BYTES,
  MAX_MEDIA_BYTES,
  networkImage,
  networkNonAsset,
} from "./resource";
import { looksLikeSvgText } from "./svg/parse";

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
  const entries = Array.isArray(har?.entries) ? har.entries.slice(-1000) : [];
  // Metadata listing is independent of complete-body acquisition limits.
  if (request.action === "list") {
    if (!(await currentDocument(request))) return null;
    const records = entries
      .map((entry) => networkImage(entry) ?? networkNonAsset(entry))
      .flatMap((entry) => (entry ? [entry] : []))
      .filter((entry) => entry.startedAt >= Math.floor(request.timeOrigin) - 50)
      .sort((a, b) => b.startedAt - a.startedAt);
    return parseResourceMetadataList(
      records.map((entry) => ({
        url: entry.url,
        observedSize: entry.size,
        mime: entry.mime,
      })),
    );
  }
  if (request.font) {
    const url = httpUrl(request.url)?.href;
    if (!url || request.media) return null;
    const match = entries
      .map(networkImage)
      .flatMap((entry) => (entry ? [entry] : []))
      .filter(
        (entry) =>
          entry.url === url &&
          entry.startedAt >= Math.floor(request.timeOrigin) - 50,
      )
      .sort((a, b) => b.startedAt - a.startedAt)[0];
    if (
      match?.category !== "font" ||
      match.size === null ||
      match.size > MAX_ASSET_BYTES
    )
      return null;
    let valid = true;
    const navigated = () => {
      valid = false;
    };
    chrome.devtools.network.onNavigated.addListener(navigated);
    try {
      if (!(await currentDocument(request)) || !valid) return null;
      const body = await readRecordedBody(match.read, () => valid);
      if (
        body.encoding !== "base64" ||
        !valid ||
        !(await currentDocument(request)) ||
        !valid
      )
        return null;
      return { body: body.content, mime: `font/${match.format}` };
    } catch {
      return null;
    } finally {
      chrome.devtools.network.onNavigated.removeListener(navigated);
    }
  }
  const images = entries
    .map(networkImage)
    .filter(
      (image) =>
        image &&
        image.startedAt >= Math.floor(request.timeOrigin) - 50 &&
        image.category !== "model" &&
        image.category !== "font" &&
        image.format !== "ktx2" &&
        image.format !== "hdr" &&
        (isMediaCategory(image.category)
          ? isMediaFile(image.format) &&
            image.size !== null &&
            image.size <= MAX_MEDIA_BYTES
          : image.size === null || image.size <= MAX_ASSET_BYTES),
    )
    .flatMap((image) => (image ? [image] : []));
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
    if (request.media && (!match || !isMediaCategory(match.category)))
      return null;
    if (!request.media && match && isMediaCategory(match.category)) return null;
    const body =
      request.media && match
        ? await readRecordedBody(match.read, () => valid, MAX_MEDIA_BYTES)
        : await readRecordedImage(url, match?.read, () => valid);
    if (!valid || !(await currentDocument(request))) return null;
    const { content, encoding } = body;
    let encoded = content;
    if (encoding === "") {
      // Only XML text is losslessly represented by this conversion. A binary
      // response without base64 encoding is unavailable, not a corrupt image.
      if (
        request.media ||
        (match && imageFormat(match.mime) !== "svg") ||
        !looksLikeSvgText(content)
      )
        return null;
      const bytes = new TextEncoder().encode(content);
      if (bytes.length > (request.media ? MAX_MEDIA_BYTES : MAX_ASSET_BYTES))
        return null;
      let binary = "";
      for (let i = 0; i < bytes.length; i += 8192) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      }
      encoded = btoa(binary);
    } else if (encoding !== "base64") {
      return null;
    }
    if (
      encoded.length > (request.media ? MAX_MEDIA_BODY_CHARS : MAX_BODY_CHARS)
    )
      return null;
    const mime = match?.mime ?? "";
    return { body: encoded, mime };
  } catch {
    return null;
  } finally {
    chrome.devtools.network.onNavigated.removeListener(navigated);
  }
}
