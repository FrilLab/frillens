import { Check, Copy, Download } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { saveBlobUrl } from "../../lib/assets/export";
import {
  ELEMENT_SCAN,
  type ElementDetails,
  formatInheritedStyles,
  formatMatchedRules,
  parseElementDetails,
  reconstructCss,
  reconstructHtml,
} from "../../lib/elements/inspect";
import { ObjectUrlRegistry } from "../../lib/runtime/object-url";
import { createTrackedTimers } from "../../lib/runtime/session";
import { Button } from "../ui/button";

function message(key: string, sub?: string) {
  return chrome.i18n.getMessage(key, sub);
}

function CodeView({
  id,
  label,
  code,
  filename,
  mime = "text/plain;charset=utf-8",
  urls,
  timers,
}: {
  id: string;
  label: string;
  code: string;
  filename?: string;
  mime?: string;
  urls: ObjectUrlRegistry;
  timers: ReturnType<typeof createTrackedTimers>;
}) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      timers.set(() => setCopied(false), 1500);
    } catch {}
  }

  function downloadText() {
    if (!filename) return;
    const blob = new Blob([code], { type: mime });
    const url = urls.create(blob);
    try {
      saveBlobUrl(url, filename);
    } finally {
      urls.scheduleRevoke(url, 1000);
    }
  }

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={id} className="text-xs font-medium">
          {label}
        </label>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-xs"
            onClick={() => void copy()}
          >
            {copied ? (
              <Check size={12} aria-hidden="true" />
            ) : (
              <Copy size={12} aria-hidden="true" />
            )}
            {message(copied ? "copied" : "copyCode")}
          </Button>
          {filename && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-xs"
              onClick={downloadText}
            >
              <Download size={12} aria-hidden="true" />
              {message("exportCode")}
            </Button>
          )}
        </div>
      </div>
      <textarea
        id={id}
        readOnly
        value={code}
        rows={7}
        className="w-full rounded-md border border-input bg-background p-2 font-mono text-xs"
      />
    </div>
  );
}

export function ElementInspector() {
  const [details, setDetails] = useState<ElementDetails | null>(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [selectionChanged, setSelectionChanged] = useState(false);
  const revision = useRef(0);
  const evalTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timersRef = useRef(createTrackedTimers());
  const urlsRef = useRef(new ObjectUrlRegistry());

  useEffect(() => {
    const timers = timersRef.current;
    const urls = urlsRef.current;
    function reset() {
      revision.current += 1;
      timers.clear(evalTimer.current);
      evalTimer.current = null;
      setDetails(null);
      setError(false);
      setBusy(false);
      setSelectionChanged(false);
    }
    function onSelChanged() {
      revision.current += 1;
      timers.clear(evalTimer.current);
      evalTimer.current = null;
      setDetails(null);
      setError(false);
      setBusy(false);
      setSelectionChanged(true);
    }
    chrome.devtools.network.onNavigated.addListener(reset);
    chrome.devtools.panels.elements?.onSelectionChanged?.addListener(
      onSelChanged,
    );
    return () => {
      chrome.devtools.network.onNavigated.removeListener(reset);
      chrome.devtools.panels.elements?.onSelectionChanged?.removeListener(
        onSelChanged,
      );
      reset();
      timers.dispose();
      urls.dispose();
    };
  }, []);

  function inspect() {
    const current = ++revision.current;
    timersRef.current.clear(evalTimer.current);
    setDetails(null);
    setError(false);
    setBusy(true);
    setSelectionChanged(false);
    evalTimer.current = timersRef.current.set(() => {
      if (revision.current !== current) return;
      revision.current += 1;
      setBusy(false);
      setError(true);
    }, 10000);
    chrome.devtools.inspectedWindow.eval(
      ELEMENT_SCAN,
      (result: unknown, exception: unknown) => {
        if (revision.current !== current) return;
        timersRef.current.clear(evalTimer.current);
        evalTimer.current = null;
        setBusy(false);
        const parsed = exception ? null : parseElementDetails(result);
        setDetails(parsed);
        setError(!parsed);
        evalTimer.current = timersRef.current.set(
          () => {
            if (revision.current === current) setDetails(null);
          },
          10 * 60 * 1000,
        );
      },
    );
  }

  const boxSummary = details
    ? [
        `margin: ${details.styles["margin-top"] ?? "0"} ${details.styles["margin-right"] ?? "0"} ${details.styles["margin-bottom"] ?? "0"} ${details.styles["margin-left"] ?? "0"}`,
        `padding: ${details.styles["padding-top"] ?? "0"} ${details.styles["padding-right"] ?? "0"} ${details.styles["padding-bottom"] ?? "0"} ${details.styles["padding-left"] ?? "0"}`,
        `border: ${details.styles["border-top-width"] ?? "0"} ${details.styles["border-right-width"] ?? "0"} ${details.styles["border-bottom-width"] ?? "0"} ${details.styles["border-left-width"] ?? "0"}`,
      ].join(" · ")
    : "";

  const inheritedText = details ? formatInheritedStyles(details) : "";

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <h2 className="font-medium">{message("elementTitle")}</h2>
        <div className="flex items-center gap-2">
          {selectionChanged && (
            <span className="text-xs text-[#1186ce]">
              {message("elementSelectionChanged")}
            </span>
          )}
          <Button type="button" size="sm" disabled={busy} onClick={inspect}>
            {message("inspectElement")}
          </Button>
        </div>
      </div>
      <p className="text-xs text-muted">{message("elementHint")}</p>
      {busy && <p role="status">{message("previewLoading")}</p>}
      {error && <p role="status">{message("elementUnavailable")}</p>}
      {details && (
        <>
          <div className="space-y-1 border-b border-border pb-2 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="flex items-center gap-2">
                <code className="font-semibold">&lt;{details.tag}&gt;</code>
                {details.role && (
                  <span className="text-xs text-muted">
                    role=&quot;{details.role}&quot;
                  </span>
                )}
                <span className="text-xs text-muted">
                  {message("elementChildren", String(details.childCount))}
                </span>
                {details.hasShadowRoot && (
                  <span className="text-xs text-muted">
                    {message("elementShadowRoot")}
                  </span>
                )}
              </span>
              <span>
                {details.width} × {details.height} ({details.x}, {details.y})
              </span>
            </div>
            <p className="font-mono text-[11px] text-muted">{boxSummary}</p>
          </div>
          <div className="grid gap-3 lg:grid-cols-2">
            <CodeView
              id="computed-css"
              label={message("computedCss")}
              code={reconstructCss(details)}
              filename={`frillens-${details.tag}.css`}
              mime="text/css;charset=utf-8"
              urls={urlsRef.current}
              timers={timersRef.current}
            />
            <CodeView
              id="reconstructed-html"
              label={message("reconstructedHtml")}
              code={reconstructHtml(details)}
              filename={`frillens-${details.tag}.html`}
              mime="text/html;charset=utf-8"
              urls={urlsRef.current}
              timers={timersRef.current}
            />
          </div>
          <CodeView
            id="matched-css"
            label={message("matchedCss")}
            code={formatMatchedRules(details) || message("noMatchedRules")}
            urls={urlsRef.current}
            timers={timersRef.current}
          />
          {inheritedText && (
            <CodeView
              id="inherited-css"
              label={message("inheritedCss")}
              code={inheritedText}
              urls={urlsRef.current}
              timers={timersRef.current}
            />
          )}
          <p className="text-xs text-muted">
            {message("inaccessibleRules", String(details.inaccessible))}
          </p>
          {details.svg && (
            <CodeView
              id="element-svg"
              label={message("svgSource")}
              code={details.svg}
              filename="frillens-element.svg"
              mime="image/svg+xml;charset=utf-8"
              urls={urlsRef.current}
              timers={timersRef.current}
            />
          )}
          <p className="text-xs text-muted">{message("elementNotice")}</p>
        </>
      )}
    </section>
  );
}
