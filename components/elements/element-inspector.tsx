import { useEffect, useRef, useState } from "react";
import {
  ELEMENT_SCAN,
  type ElementDetails,
  formatMatchedRules,
  parseElementDetails,
  reconstructCss,
} from "../../lib/elements/inspect";
import { Button } from "../ui/button";

function message(key: string) {
  return chrome.i18n.getMessage(key);
}

function CodeView({
  id,
  label,
  code,
}: {
  id: string;
  label: string;
  code: string;
}) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-xs font-medium">
        {label}
      </label>
      <textarea
        id={id}
        readOnly
        value={code}
        rows={8}
        className="w-full rounded-md border border-input bg-background p-2 font-mono text-xs"
      />
    </div>
  );
}

export function ElementInspector() {
  const [details, setDetails] = useState<ElementDetails | null>(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    function reset() {
      revision.current += 1;
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
      setDetails(null);
      setError(false);
      setBusy(false);
    }
    chrome.devtools.network.onNavigated.addListener(reset);
    return () => {
      chrome.devtools.network.onNavigated.removeListener(reset);
      reset();
    };
  }, []);

  function inspect() {
    const current = ++revision.current;
    if (timer.current !== null) clearTimeout(timer.current);
    setDetails(null);
    setError(false);
    setBusy(true);
    timer.current = setTimeout(() => {
      if (revision.current !== current) return;
      revision.current += 1;
      setBusy(false);
      setError(true);
    }, 10000);
    chrome.devtools.inspectedWindow.eval(
      ELEMENT_SCAN,
      (result: unknown, exception: unknown) => {
        if (revision.current !== current) return;
        if (timer.current !== null) clearTimeout(timer.current);
        setBusy(false);
        const parsed = exception ? null : parseElementDetails(result);
        setDetails(parsed);
        setError(!parsed);
        timer.current = setTimeout(
          () => {
            if (revision.current === current) setDetails(null);
          },
          10 * 60 * 1000,
        );
      },
    );
  }

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <h2 className="font-medium">{message("elementTitle")}</h2>
        <Button type="button" size="sm" disabled={busy} onClick={inspect}>
          {message("inspectElement")}
        </Button>
      </div>
      <p className="text-xs text-muted">{message("elementHint")}</p>
      {busy && <p role="status">{message("previewLoading")}</p>}
      {error && <p role="status">{message("elementUnavailable")}</p>}
      {details && (
        <>
          <div className="flex justify-between border-b border-border pb-2 text-sm">
            <code>{details.tag}</code>
            <span>
              {details.width} × {details.height}
            </span>
          </div>
          <CodeView
            id="computed-css"
            label={message("computedCss")}
            code={reconstructCss(details)}
          />
          <CodeView
            id="matched-css"
            label={message("matchedCss")}
            code={formatMatchedRules(details)}
          />
          <p className="text-xs text-muted">
            {chrome.i18n.getMessage(
              "inaccessibleRules",
              String(details.inaccessible),
            )}
          </p>
          {details.svg && (
            <CodeView
              id="element-svg"
              label={message("svgSource")}
              code={details.svg}
            />
          )}
          <p className="text-xs text-muted">{message("elementNotice")}</p>
        </>
      )}
    </section>
  );
}
