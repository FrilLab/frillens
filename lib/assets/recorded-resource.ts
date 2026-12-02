import { MAX_ASSET_BYTES } from "./resource";
import { SvgStageError } from "./svg/types";

export type RecordedReader = (
  callback: (content: string, encoding: string) => void,
) => void;

export function responseUnavailable(reason: string) {
  return new SvgStageError(
    "unavailable",
    "response_availability",
    "source_unavailable",
    reason,
  );
}

// Chrome supplies complete response strings, not streams. The API cannot
// enforce a pre-allocation limit when the response size is unknown.
export function readRecordedBody(
  reader: RecordedReader,
  isCurrent: () => boolean,
  maxBytes = MAX_ASSET_BYTES,
): Promise<{ content: string; encoding: string }> {
  return new Promise((resolve, reject) => {
    let finished = false;
    const timer = setTimeout(() => {
      finished = true;
      reject(responseUnavailable("response_read_timeout"));
    }, 10000);
    try {
      reader((content, encoding) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (!isCurrent()) {
          reject(responseUnavailable("inspection_changed"));
        } else if (typeof content !== "string" || !content) {
          reject(responseUnavailable("missing_response_body"));
        } else if (content.length > Math.ceil(maxBytes / 3) * 4) {
          reject(
            new SvgStageError(
              "oversize",
              "decoding",
              "size_limit_exceeded",
              "source_bytes_exceeded",
            ),
          );
        } else {
          resolve({ content, encoding });
        }
      });
    } catch {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(responseUnavailable("response_read_failed"));
    }
  });
}

function normalizedUrl(value: string): string | null {
  if (value.length > 8192) return null;
  try {
    const url = new URL(value);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    ) {
      return null;
    }
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

// Match only a previously observed, exact HTTP(S) URL in the inspected page.
// Never request the URL ourselves or read arbitrary scripts/documents.
export function findRecordedResource(
  targetUrl: string,
  isCurrent: () => boolean,
): Promise<RecordedReader> {
  return new Promise((resolve, reject) => {
    if (
      !isCurrent() ||
      typeof chrome.devtools.inspectedWindow.getResources !== "function"
    ) {
      reject(responseUnavailable("missing_response_body"));
      return;
    }
    const target = normalizedUrl(targetUrl);
    if (!target) {
      reject(responseUnavailable("missing_response_body"));
      return;
    }
    let finished = false;
    const timer = setTimeout(() => {
      finished = true;
      reject(responseUnavailable("resource_lookup_timeout"));
    }, 5000);
    try {
      chrome.devtools.inspectedWindow.getResources((resources) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (!isCurrent()) {
          reject(responseUnavailable("inspection_changed"));
          return;
        }
        if (!Array.isArray(resources) || resources.length > 5000) {
          reject(responseUnavailable("resource_lookup_limit"));
          return;
        }
        const matches = resources.filter(
          (resource) =>
            typeof resource.url === "string" &&
            normalizedUrl(resource.url) === target &&
            typeof resource.getContent === "function",
        );
        const match = matches[0];
        if (matches.length !== 1 || !match) {
          reject(
            responseUnavailable(
              matches.length > 1
                ? "ambiguous_page_resource"
                : "missing_response_body",
            ),
          );
          return;
        }
        resolve((callback) => match.getContent(callback));
      });
    } catch {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(responseUnavailable("resource_lookup_failed"));
    }
  });
}

export async function readRecordedImage(
  url: string | undefined,
  reader: RecordedReader | undefined,
  isCurrent: () => boolean,
) {
  if (reader) {
    try {
      return {
        ...(await readRecordedBody(reader, isCurrent)),
        strategy: "har" as const,
      };
    } catch (error) {
      if (
        !url ||
        !isCurrent() ||
        !(error instanceof SvgStageError) ||
        error.diagnostic.status !== "source_unavailable"
      )
        throw error;
    }
  }
  if (!url || !isCurrent()) throw responseUnavailable("missing_response_body");
  const resource = await findRecordedResource(url, isCurrent);
  return {
    ...(await readRecordedBody(resource, isCurrent)),
    strategy: "loaded_resource" as const,
  };
}
