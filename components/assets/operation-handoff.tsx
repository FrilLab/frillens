import { useEffect, useRef } from "react";
import { Button } from "../ui/button";

const msg = (key: string) => chrome.i18n.getMessage(key);

export function OperationHandoff({
  required,
  ready,
  failed,
  onOpen,
  onContinue,
  onCancel,
}: {
  required: boolean;
  ready: boolean;
  failed: boolean;
  onOpen: () => void;
  onContinue: () => void;
  onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-labelledby="operation-handoff-title"
      aria-describedby="operation-handoff-detail"
      className="m-auto w-[min(90%,24rem)] space-y-3 rounded-md border border-border bg-background p-4 text-foreground backdrop:bg-black/40"
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
    >
      <h2 id="operation-handoff-title" className="text-sm font-semibold">
        {msg("operationHandoffTitle")}
      </h2>
      <p id="operation-handoff-detail" className="text-sm text-muted">
        {msg(
          required ? "operationHandoffRequired" : "operationHandoffRecommended",
        )}
      </p>
      {failed && (
        <p role="status" className="text-sm">
          {msg("operationHandoffStale")}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          {msg("cancelBatch")}
        </Button>
        {!required && (
          <Button size="sm" variant="outline" onClick={onContinue}>
            {msg("operationContinueHere")}
          </Button>
        )}
        <Button size="sm" disabled={!ready} onClick={onOpen}>
          {msg("popupOpenSidePanel")}
        </Button>
      </div>
    </dialog>
  );
}
