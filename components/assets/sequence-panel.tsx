import { Download, LoaderCircle } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { exportName } from "../../lib/assets/export";
import { waitForDownloadCompletion } from "../../lib/assets/native-download";
import type { PopupSession } from "../../lib/assets/popup";
import type { PreviewBackground } from "../../lib/assets/preview-background";
import { sanitizeLeafFilename } from "../../lib/assets/resource";
import type { createThumbnailQueue } from "../../lib/assets/thumbnail-queue";
import type { OperationClient } from "../../lib/runtime/operation-client";
import type {
  QuickDocumentScope,
  QuickOperationRequest,
  QuickSurface,
} from "../../lib/runtime/quick-operation";
import type { ImageSequence } from "../../types/image-sequence";
import { Button } from "../ui/button";
import { BatchDownload } from "./batch-download";
import {
  drawSequenceFrame,
  type FramePreview,
  ImageSequenceViewer,
  SequenceCover,
  sequenceMetadata,
  sequenceStatus,
} from "./image-sequence-viewer";

const msg = (key: string, values?: string[]) =>
  chrome.i18n.getMessage(key, values);

interface FrameOwner {
  sequence: ImageSequence;
  document: QuickDocumentScope;
  session: PopupSession;
  queue: ReturnType<typeof createThumbnailQueue>;
}

function useSequenceReader(
  { sequence, document, session }: FrameOwner,
  cachedOnly = false,
) {
  const latest = useRef(sequence);
  latest.current = sequence;
  const read = useCallback(
    async (id: number, signal?: AbortSignal) => {
      const { frames, width, height, format } = latest.current;
      const frame = frames.find(({ assetId }) => assetId === id);
      const asset = frame && session.sequenceAsset(frame.assetId);
      const url = asset && session.sourceDetails(asset)?.url;
      if (!frame || !asset || frame.revision !== asset.revision || !url)
        throw new Error("unavailable");
      return session.readSequenceFrame(
        document,
        { asset, url, width, height, format },
        signal,
        cachedOnly,
      );
    },
    [cachedOnly, document, session],
  );
  const load = useCallback<FramePreview>(
    async (index, signal, onEvicted) => {
      const { frames, width, height } = latest.current;
      const frame = frames[index];
      if (!frame) throw new Error("unavailable");
      const blob = await read(frame.assetId, signal);
      const png = await drawSequenceFrame(blob, signal, width, height);
      const release = session.retainSequencePreview(
        document,
        frame.assetId,
        png.size,
        onEvicted,
      );
      if (!release) throw new Error("unavailable");
      return { blob: png, release };
    },
    [read, document, session],
  );
  return { read, load };
}

export function SequenceCard(props: FrameOwner & { open: () => void }) {
  const { sequence, open, queue } = props;
  const { load } = useSequenceReader(props, true);
  const status = sequenceStatus(sequence);
  return (
    <li className="flex min-w-0 flex-col rounded-md border border-border p-1.5 hover:bg-accent">
      <button
        type="button"
        onClick={open}
        className="flex min-w-0 flex-col gap-1 rounded-sm text-left text-xs focus-visible:ring-2 focus-visible:ring-ring"
      >
        <SequenceCover load={load} queue={queue} owner={sequence.id} />
        <span className="w-full truncate font-medium" title={sequence.name}>
          {sequence.name}
        </span>
        <span className="text-[11px] text-muted">
          {sequenceMetadata(sequence)}
        </span>
        {status && <span className="text-[11px] text-muted">{status}</span>}
      </button>
    </li>
  );
}

const noop = () => {};

export function SequencePanel(
  props: FrameOwner & {
    close: () => void;
    safeMode: boolean;
    background: PreviewBackground;
    route: (
      request: QuickOperationRequest,
      proceed: () => void,
      contextFailure?: boolean,
    ) => boolean;
    filePreferred: boolean;
    onHandedOff: (ids: number[]) => void;
    operationClient?: OperationClient | undefined;
    surface?: QuickSurface | undefined;
  },
) {
  const {
    sequence,
    close,
    queue,
    safeMode,
    background,
    route,
    filePreferred,
    onHandedOff,
    session,
    operationClient,
    surface,
    document,
  } = props;
  const { read, load } = useSequenceReader(props);
  const archive = useRef<AbortController | null>(null);
  const currentOp = useRef<AbortController | null>(null);
  const [position, setPosition] = useState(0);
  const [currentBusy, setCurrentBusy] = useState(false);
  const [currentStatus, setCurrentStatus] = useState("");
  const [zipActive, setZipActive] = useState(false);

  const frameEntries = useMemo(() => {
    const seen = new Set<number>();
    const list: {
      position: number;
      assetId: number;
      revision: number | undefined;
      asset: NonNullable<ReturnType<PopupSession["sequenceAsset"]>>;
    }[] = [];
    for (const [index, frame] of sequence.frames.entries()) {
      if (seen.has(frame.assetId)) continue;
      const asset = session.sequenceAsset(frame.assetId);
      if (!asset || asset.revision !== frame.revision) continue;
      seen.add(frame.assetId);
      list.push({
        position: index,
        assetId: frame.assetId,
        revision: frame.revision,
        asset,
      });
    }
    return list;
  }, [sequence.frames, session]);

  const frameSignature = frameEntries
    .map(({ assetId, revision }) => `${assetId}:${revision}`)
    .join(",");

  const [selectedIds, setSelectedIds] = useState<number[]>(() =>
    frameEntries.map(({ assetId }) => assetId),
  );
  const previousSequenceId = useRef(sequence.id);
  useEffect(() => {
    void frameSignature;
    const valid = new Set(frameEntries.map(({ assetId }) => assetId));
    if (previousSequenceId.current !== sequence.id) {
      previousSequenceId.current = sequence.id;
      setPosition(0);
      setSelectedIds(frameEntries.map(({ assetId }) => assetId));
      setCurrentStatus("");
      return;
    }
    setSelectedIds((ids) => {
      const next = ids.filter((id) => valid.has(id));
      return next.length === ids.length ? ids : next;
    });
  }, [sequence.id, frameSignature, frameEntries]);

  useEffect(() => {
    const controller = new AbortController();
    archive.current = controller;
    return () => {
      controller.abort();
      currentOp.current?.abort();
      currentOp.current = null;
    };
  }, []);

  const frames = useMemo(
    () => frameEntries.map(({ asset }) => asset),
    [frameEntries],
  );
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedFrames = useMemo(
    () => frames.filter((asset) => selectedIdSet.has(asset.id)),
    [frames, selectedIdSet],
  );

  const clampedIndex = Math.min(
    position,
    Math.max(0, sequence.frames.length - 1),
  );
  const currentFrame = sequence.frames[clampedIndex];
  const currentAsset = currentFrame
    ? session.sequenceAsset(currentFrame.assetId)
    : undefined;
  const currentAvailable = Boolean(
    currentFrame &&
      currentAsset &&
      currentAsset.revision === currentFrame.revision,
  );

  async function downloadCurrent() {
    if (!currentFrame || !currentAsset || !currentAvailable) return;
    if (currentBusy || zipActive || currentOp.current) return;
    const controller = new AbortController();
    currentOp.current = controller;
    setCurrentBusy(true);
    setCurrentStatus("sequenceCurrentDownloading");
    const op = operationClient?.start({
      name: currentAsset.name,
      kind: "image-download",
      stage: "acquiring",
      tabId: document.tabId,
      surface,
      cancellable: true,
      signal: controller.signal,
      onCancel: () => controller.abort(),
    });
    try {
      const blob = await read(currentFrame.assetId, controller.signal);
      controller.signal.throwIfAborted();
      const filename = exportName(currentAsset, blob);
      if (op) {
        operationClient?.update(
          op.id,
          {
            name: filename,
            stage: "saving",
            completedBytes: 0,
            totalBytes: blob.size,
          },
          true,
        );
      }
      const url = URL.createObjectURL(blob);
      try {
        const id = await chrome.downloads.download({
          url,
          filename,
          conflictAction: "uniquify",
        });
        if (op) void operationClient?.attachBrowserDownload(op.id, id);
        await waitForDownloadCompletion(id, controller.signal);
      } finally {
        URL.revokeObjectURL(url);
      }
      if (op && !controller.signal.aborted) {
        operationClient?.complete(op.id, {
          completedBytes: blob.size,
          totalBytes: blob.size,
        });
      }
      if (!controller.signal.aborted)
        setCurrentStatus("sequenceCurrentDownloaded");
    } catch {
      if (!controller.signal.aborted) {
        if (op) operationClient?.fail(op.id, "sequenceCurrentFailed");
        setCurrentStatus("sequenceCurrentFailed");
      }
    } finally {
      if (currentOp.current === controller) {
        currentOp.current = null;
        setCurrentBusy(false);
      }
    }
  }

  return (
    <ImageSequenceViewer
      sequence={sequence}
      close={close}
      load={load}
      queue={queue}
      position={clampedIndex}
      onPositionChange={setPosition}
      archive={
        <div className="space-y-2 border-t border-border pt-2">
          <details className="rounded border border-border px-2 py-1.5 text-xs">
            <summary className="flex cursor-pointer items-center justify-between gap-2 select-none">
              <span className="font-medium">{msg("sequenceFramesTitle")}</span>
              <span className="text-muted tabular-nums">
                {msg("sequenceSelectedCount", [String(selectedFrames.length)])}
              </span>
            </summary>
            <div className="mt-2 space-y-1.5">
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-xs"
                  disabled={
                    zipActive || selectedFrames.length === frames.length
                  }
                  onClick={() => setSelectedIds(frames.map((item) => item.id))}
                >
                  {msg("sequenceSelectAll")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-xs"
                  disabled={zipActive || selectedFrames.length === 0}
                  onClick={() => setSelectedIds([])}
                >
                  {msg("sequenceClearSelection")}
                </Button>
              </div>
              <ul className="max-h-36 space-y-1 overflow-y-auto pr-0.5">
                {frameEntries.map((entry) => (
                  <li
                    key={entry.assetId}
                    className="flex min-w-0 items-center gap-1.5"
                  >
                    <input
                      type="checkbox"
                      className="shrink-0 accent-[#1186ce]"
                      aria-label={`${msg("selectAsset")} ${entry.asset.name}`}
                      checked={selectedIdSet.has(entry.assetId)}
                      disabled={zipActive}
                      onChange={(event) => {
                        const checked = event.currentTarget.checked;
                        setSelectedIds((ids) =>
                          checked
                            ? [...new Set([...ids, entry.assetId])]
                            : ids.filter((id) => id !== entry.assetId),
                        );
                      }}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="filter"
                      className="h-auto min-h-6 min-w-0 flex-1 justify-start whitespace-normal break-all px-2 text-xs"
                      title={entry.asset.name}
                      aria-pressed={clampedIndex === entry.position}
                      onClick={() => setPosition(entry.position)}
                    >
                      #{entry.position + 1} · {entry.asset.name}
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          </details>

          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2 text-xs"
              disabled={!currentAvailable || currentBusy || zipActive}
              aria-label={msg("downloadCurrentFile")}
              tooltip={msg("downloadCurrentFile")}
              onClick={() => void downloadCurrent()}
            >
              {currentBusy ? (
                <LoaderCircle
                  size={13}
                  className="animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <Download size={13} aria-hidden="true" />
              )}
              {msg("downloadCurrentShort")}
            </Button>
            <BatchDownload
              blocked={currentBusy}
              onActivityChange={setZipActive}
              sequenceArchive={`${sanitizeLeafFilename(sequence.name.replace(/ +/g, "-")).slice(0, 80)}-sequence.zip`}
              selected={selectedFrames}
              visible={frames}
              safeMode={safeMode}
              onSafeModeChange={noop}
              onSelect={setSelectedIds}
              handedOff={new Set()}
              onHandedOff={onHandedOff}
              onRoute={(request, proceed, contextFailure) => {
                const { name, format, width, height } = sequence;
                return route(
                  { ...request, sequence: { name, format, width, height } },
                  proceed,
                  contextFailure,
                );
              }}
              filePreferred={filePreferred}
              read={(asset, signal) =>
                read(
                  asset.id,
                  signal && archive.current
                    ? AbortSignal.any([signal, archive.current.signal])
                    : signal,
                )
              }
              previewBackground={background}
              onPreviewBackgroundChange={noop}
              operationClient={operationClient}
              surface={surface}
              tabId={document.tabId}
            />
          </div>
          {currentStatus && (
            <p role="status" className="text-xs text-muted">
              {msg(currentStatus)}
            </p>
          )}
        </div>
      }
    />
  );
}
