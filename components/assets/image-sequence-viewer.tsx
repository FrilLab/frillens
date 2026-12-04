import { ChevronLeft, ChevronRight } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { createThumbnailQueue } from "../../lib/assets/thumbnail-queue";
import type { ImageSequence } from "../../types/image-sequence";
import { Button } from "../ui/button";
import { DetailHeader } from "./asset-detail-header";

const msg = (key: string, values?: string[]) =>
  chrome.i18n.getMessage(key, values);
const FRAME_CACHE_COUNT = 3;
const FRAME_CACHE_BYTES = 1536 * 1024;
const FRAME_BYTES = FRAME_CACHE_BYTES / FRAME_CACHE_COUNT;
const DRAG_STEP = 24;

export function sequenceMetadata(sequence: ImageSequence) {
  return `${sequence.format.toUpperCase()} · ${sequence.width} × ${sequence.height} · ${msg("sequenceCount", [String(sequence.frames.length)])}`;
}

export function sequenceStatus(sequence: ImageSequence) {
  if (sequence.kind === "rotation") return msg("sequenceRotation");
  if (sequence.completeness === "partial") return msg("sequencePartial");
  if (sequence.kind === "rotation-candidate")
    return msg("sequenceRotationCandidate");
  return "";
}

export type FramePreview = (
  index: number,
  signal: AbortSignal,
  onEvicted: () => void,
) => Promise<{ blob: Blob; release: () => void }>;

export async function drawSequenceFrame(
  blob: Blob,
  signal: AbortSignal,
  width: number,
  height: number,
) {
  signal.throwIfAborted();
  const scale = Math.min(1, 768 / width, 576 / height);
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const image = await createImageBitmap(blob, {
    resizeWidth: w,
    resizeHeight: h,
    resizeQuality: "high",
  });
  let canvas: OffscreenCanvas | undefined;
  try {
    signal.throwIfAborted();
    canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("unavailable");
    ctx.drawImage(image, 0, 0, w, h);
    let output = await canvas.convertToBlob({
      type: "image/webp",
      quality: 0.88,
    });
    if (output.size > FRAME_BYTES) {
      canvas.width = Math.max(1, Math.floor(w / 2));
      canvas.height = Math.max(1, Math.floor(h / 2));
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      output = await canvas.convertToBlob({
        type: "image/webp",
        quality: 0.78,
      });
    }
    signal.throwIfAborted();
    if (!output.size || output.size > FRAME_BYTES)
      throw new Error("frame preview limit");
    return output;
  } finally {
    image.close();
    if (canvas) canvas.width = canvas.height = 0;
  }
}

type FrameQueue = ReturnType<typeof createThumbnailQueue>;

function useFramePreview(
  index: number,
  load: FramePreview,
  queue: FrameQueue,
  owner: string,
) {
  const cache = useRef(new Map<number, { url: string; release: () => void }>());
  const [, setRevision] = useState(0);
  const [missing, setMissing] = useState<number | null>(null);
  const displayed = useRef(index);
  displayed.current = index;
  useEffect(() => {
    const entries = cache.current;
    return () => {
      const owned = [...entries.values()];
      entries.clear();
      for (const { release } of owned) release();
    };
  }, []);
  useEffect(() => {
    const entries = cache.current;
    const cached = entries.get(index);
    if (cached) {
      entries.delete(index);
      entries.set(index, cached);
      return;
    }
    setMissing(null);
    return queue.enqueue(`${owner}:${index}`, async (signal) => {
      let url: string | undefined;
      try {
        const { blob, release } = await load(index, signal, () => {
          if (url) URL.revokeObjectURL(url);
          if (url && entries.get(index)?.url === url) {
            entries.delete(index);
            if (displayed.current === index) setMissing(index);
          }
        });
        if (signal.aborted) {
          release();
          return;
        }
        try {
          url = URL.createObjectURL(blob);
        } catch (error) {
          release();
          throw error;
        }
        entries.set(index, { url, release });
        if (entries.size > FRAME_CACHE_COUNT) {
          const oldest = entries.values().next().value;
          oldest?.release();
        }
        setRevision((revision) => revision + 1);
      } catch {
        if (!signal.aborted) setMissing(index);
      }
    });
  }, [index, load, queue, owner]);
  return { src: cache.current.get(index)?.url, missing: missing === index };
}

export function SequenceCover({
  load,
  queue,
  owner,
}: {
  load: FramePreview;
  queue: FrameQueue;
  owner: string;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const node = anchor.current;
    if (!node) return;
    const observer = new IntersectionObserver(([entry]) =>
      setNear(Boolean(entry?.isIntersecting)),
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return (
    <span
      ref={anchor}
      className="asset-preview-background relative flex aspect-[3/2] w-full items-center justify-center overflow-hidden rounded-sm"
    >
      {near && <SequenceCoverImage load={load} queue={queue} owner={owner} />}
    </span>
  );
}

function SequenceCoverImage({
  load,
  queue,
  owner,
}: {
  load: FramePreview;
  queue: FrameQueue;
  owner: string;
}) {
  const { src, missing } = useFramePreview(0, load, queue, owner);
  return src ? (
    <img
      alt=""
      src={src}
      className="absolute inset-0 size-full object-contain"
    />
  ) : (
    <span className="text-[11px] text-muted">
      {msg(missing ? "sequenceMissingFrame" : "previewLoading")}
    </span>
  );
}

export function ImageSequenceViewer({
  sequence,
  close,
  load,
  archive,
  queue,
  position: controlledPosition,
  onPositionChange,
}: {
  sequence: ImageSequence;
  close: () => void;
  load: FramePreview;
  archive: ReactNode;
  queue: FrameQueue;
  position?: number;
  onPositionChange?: (position: number) => void;
}) {
  const [internalPosition, setInternalPosition] = useState(0);
  const position = controlledPosition ?? internalPosition;
  const setPosition = onPositionChange ?? setInternalPosition;
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ id: number; x: number; start: number } | null>(null);
  const count = sequence.frames.length;
  const index = Math.min(position, count - 1);
  const { src, missing } = useFramePreview(index, load, queue, "detail");
  const wrap = sequence.kind === "rotation";
  const go = (value: number) =>
    setPosition(
      wrap
        ? ((value % count) + count) % count
        : Math.min(count - 1, Math.max(0, value)),
    );
  const frame = sequence.frames[index];
  const label = msg("sequenceFrame", [String(index + 1), String(count)]);
  const status = sequenceStatus(sequence);
  return (
    <section className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
      <DetailHeader
        name={sequence.name}
        metadata={sequenceMetadata(sequence)}
        onClose={close}
      />
      {status && <p className="text-xs text-muted">{status}</p>}
      <section
        aria-label={msg("sequencePreview")}
        className={`asset-preview-background relative flex min-h-36 flex-1 touch-pan-y select-none items-center justify-center overflow-hidden rounded border border-border ${dragging ? "cursor-grabbing" : "cursor-grab"}`}
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = {
            id: event.pointerId,
            x: event.clientX,
            start: index,
          };
          setDragging(true);
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (event.pointerId === start?.id)
            go(start.start + Math.trunc((start.x - event.clientX) / DRAG_STEP));
        }}
        onLostPointerCapture={() => {
          drag.current = null;
          setDragging(false);
        }}
        onPointerCancel={() => {
          drag.current = null;
          setDragging(false);
        }}
      >
        {src ? (
          <img
            src={src}
            alt={label}
            draggable={false}
            className="absolute inset-0 size-full object-contain"
          />
        ) : (
          <p role="status" className="rounded bg-background px-2 py-1 text-xs">
            {msg(missing ? "sequenceMissingFrame" : "previewLoading")}
          </p>
        )}
      </section>
      <div className="flex items-center gap-2">
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label={msg("sequencePrevious")}
          disabled={!wrap && index === 0}
          onClick={() => go(index - 1)}
        >
          <ChevronLeft aria-hidden="true" size={16} />
        </Button>
        <input
          type="range"
          min={0}
          max={count - 1}
          value={index}
          aria-label={msg("sequencePreview")}
          aria-valuetext={label}
          onChange={(event) => go(Number(event.target.value))}
          className="min-w-0 flex-1 accent-[#1186ce]"
        />
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label={msg("sequenceNext")}
          disabled={!wrap && index === count - 1}
          onClick={() => go(index + 1)}
        >
          <ChevronRight aria-hidden="true" size={16} />
        </Button>
      </div>
      <p className="text-center text-xs text-muted">
        {label}
        {wrap && frame ? ` · ${frame.index}°` : ""}
      </p>
      {archive}
    </section>
  );
}
