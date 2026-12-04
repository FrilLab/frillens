import { useCallback, useEffect, useRef } from "react";
import type { PopupSession } from "../../lib/assets/popup";
import type { PreviewBackground } from "../../lib/assets/preview-background";
import { sanitizeLeafFilename } from "../../lib/assets/resource";
import type { createThumbnailQueue } from "../../lib/assets/thumbnail-queue";
import type {
  QuickDocumentScope,
  QuickOperationRequest,
} from "../../lib/runtime/quick-operation";
import type { ImageSequence } from "../../types/image-sequence";
import { BatchDownload } from "./batch-download";
import {
  drawSequenceFrame,
  type FramePreview,
  ImageSequenceViewer,
  SequenceCover,
  sequenceMetadata,
  sequenceStatus,
} from "./image-sequence-viewer";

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
  } = props;
  const { read, load } = useSequenceReader(props);
  const archive = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    archive.current = controller;
    return () => controller.abort();
  }, []);
  const frames = [
    ...new Set(sequence.frames.map(({ assetId }) => assetId)),
  ].flatMap((id) => {
    const asset = props.session.sequenceAsset(id);
    return asset ? [asset] : [];
  });
  return (
    <ImageSequenceViewer
      sequence={sequence}
      close={close}
      load={load}
      queue={queue}
      archive={
        <BatchDownload
          sequenceArchive={`${sanitizeLeafFilename(sequence.name.replace(/ +/g, "-")).slice(0, 80)}-sequence.zip`}
          selected={frames}
          visible={frames}
          safeMode={safeMode}
          onSafeModeChange={noop}
          onSelect={noop}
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
        />
      }
    />
  );
}
