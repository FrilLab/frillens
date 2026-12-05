import { useCallback, useEffect, useRef, useState } from "react";
import { prepareEditedSvg } from "../../lib/assets/svg/edit";
import { decodeImageDimensions } from "../../lib/assets/svg/preview";
import { SvgStageError } from "../../lib/assets/svg/types";

type ValidDraft = ReturnType<typeof prepareEditedSvg> & { url: string };

function errorKey(error: unknown) {
  if (error instanceof SvgStageError) {
    if (error.diagnostic.status === "size_limit_exceeded")
      return "svgEditLimit";
    if (error.diagnostic.status === "export_restricted")
      return "svgEditRestricted";
  }
  return "svgEditInvalid";
}

/** Keep only the last renderable draft and cancel obsolete validation. */
export function useSvgDraft(source: string) {
  const [draft, setDraft] = useState<string | null>(null);
  const [last, setLast] = useState<ValidDraft | null>(null);
  const [error, setError] = useState("");
  const operation = useRef<AbortController | null>(null);
  const previewUrl = useRef<string | null>(null);

  const reset = useCallback(() => {
    operation.current?.abort();
    if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
    previewUrl.current = null;
    setDraft(null);
    setLast(null);
    setError("");
  }, []);

  useEffect(
    () => () => {
      operation.current?.abort();
      if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
      previewUrl.current = null;
    },
    [],
  );

  useEffect(() => {
    if (draft === null || draft === source) return;
    const controller = new AbortController();
    operation.current = controller;
    const timer = setTimeout(async () => {
      try {
        const candidate = prepareEditedSvg(draft);
        await decodeImageDimensions(candidate.previewBlob, controller.signal);
        controller.signal.throwIfAborted();
        const url = URL.createObjectURL(candidate.previewBlob);
        if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
        previewUrl.current = url;
        setLast({ ...candidate, url });
        setError("");
      } catch (cause) {
        if (!controller.signal.aborted) setError(errorKey(cause));
      }
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
      if (operation.current === controller) operation.current = null;
    };
  }, [draft, source]);

  function change(value: string) {
    if (value === source) {
      reset();
      return;
    }
    operation.current?.abort();
    setError("");
    setDraft(value);
  }

  const dirty = draft !== null && draft !== source;
  return {
    text: draft ?? source,
    dirty,
    last: dirty ? last : null,
    current: dirty && !error && last?.source === draft ? last : null,
    error: dirty ? error : "",
    change,
    reset,
  };
}
