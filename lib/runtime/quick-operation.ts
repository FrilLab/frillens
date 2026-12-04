import type { SequenceFormat } from "../../types/image-sequence";

export type QuickSurface = "popup" | "sidepanel";
export type QuickOperation = "archive" | "media-save" | "media-inspect";

export interface SequenceArchive {
  name: string;
  format: SequenceFormat;
  width: number;
  height: number;
}

export interface QuickOperationRequest {
  operation: QuickOperation;
  assetIds: number[];
  knownBytes: number;
  needsFile: boolean;
  sequence?: SequenceArchive;
}

export type OperationRoute =
  | "direct"
  | "recommended"
  | "required"
  | "unavailable";

const LONG_OPERATION_BYTES = 256 * 1024 * 1024;

export function routeQuickOperation(
  surface: QuickSurface,
  request: Pick<QuickOperationRequest, "knownBytes" | "needsFile">,
  capability: { fileDestination: boolean; canOpenSidePanel: boolean },
): OperationRoute {
  if (request.needsFile && !capability.fileDestination) {
    return surface === "popup" && capability.canOpenSidePanel
      ? "required"
      : "unavailable";
  }

  return surface === "popup" &&
    capability.canOpenSidePanel &&
    request.knownBytes > LONG_OPERATION_BYTES
    ? "recommended"
    : "direct";
}

export interface QuickDocumentScope {
  tabId: number;
  windowId: number;
  documentId: string;
  origin: string;
  href: string;
  generation: string;
}

export interface QuickHandoff {
  scope: QuickDocumentScope;
  operation: QuickOperation;
  sources: string[];
  nonce: string;
  sequence?: SequenceArchive;
}

export const QUICK_HANDOFF = "frillens-quick-handoff";

export function handoffKey(tabId: number) {
  return `quick-handoff:${tabId}`;
}

export async function assetSourceId(source: string) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(source),
  );
  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
