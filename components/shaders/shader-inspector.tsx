import {
  Check,
  Copy,
  Download,
  RefreshCw,
  ScanLine,
  Search,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { saveBlobUrl } from "../../lib/assets/export";
import { ObjectUrlRegistry } from "../../lib/runtime/object-url";
import { createTrackedTimers } from "../../lib/runtime/session";
import {
  createShaderSession,
  type ShaderCandidate,
  type ShaderSession,
} from "../../lib/shaders/devtools";
import type { ShaderEntry, ShaderLanguage } from "../../types/shader";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

type LanguageFilter = "all" | ShaderLanguage;

const msg = (key: string, sub?: string) => chrome.i18n.getMessage(key, sub);

export function ShaderInspector() {
  const [candidates, setCandidates] = useState<ShaderCandidate[]>([]);
  const [active, setActive] = useState(false);
  const [hookEnabled, setHookEnabled] = useState(false);
  const [filter, setFilter] = useState<LanguageFilter>("all");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<ShaderCandidate | null>(null);
  const [entry, setEntry] = useState<ShaderEntry | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [copied, setCopied] = useState(false);
  const [sourceQuery, setSourceQuery] = useState("");
  const [sourceLine, setSourceLine] = useState<number | null>(null);
  const sourceField = useRef<HTMLTextAreaElement>(null);
  const sourceOffset = useRef(0);

  const session = useRef<ShaderSession | null>(null);
  const revision = useRef(0);
  const timersRef = useRef(createTrackedTimers());
  const urlsRef = useRef(new ObjectUrlRegistry());

  useEffect(() => {
    const timers = timersRef.current;
    const urls = urlsRef.current;
    const instance = createShaderSession(
      setCandidates,
      (running) => {
        setActive(running);
        if (!running) {
          revision.current += 1;
          setSelected(null);
          setEntry(null);
          setLoading(false);
          setError(false);
        }
      },
      setHookEnabled,
    );
    session.current = instance;
    return () => {
      instance.dispose();
      session.current = null;
      timers.dispose();
      urls.dispose();
    };
  }, []);

  async function select(item: ShaderCandidate) {
    const rev = ++revision.current;
    setSelected(item);
    setEntry(null);
    setError(false);
    setCopied(false);
    setSourceQuery("");
    setSourceLine(null);
    sourceOffset.current = 0;
    if (!item.readable || !session.current) return;
    setLoading(true);
    try {
      const loaded = await session.current.read(item);
      if (rev !== revision.current) return;
      setEntry(loaded);
    } catch {
      if (rev === revision.current) setError(true);
    } finally {
      if (rev === revision.current) setLoading(false);
    }
  }

  async function copySource() {
    if (!entry) return;
    try {
      await navigator.clipboard.writeText(entry.source);
      setCopied(true);
      timersRef.current.set(() => setCopied(false), 1500);
    } catch {}
  }

  function findSource() {
    if (!entry || !sourceQuery) return;
    const source = entry.source.replace(/\r\n?/g, "\n");
    let offset = source.indexOf(sourceQuery, sourceOffset.current);
    if (offset < 0) offset = source.indexOf(sourceQuery);
    if (offset < 0) {
      setSourceLine(0);
      return;
    }
    sourceOffset.current = offset + sourceQuery.length;
    setSourceLine(source.slice(0, offset).split("\n").length);
    sourceField.current?.focus();
    sourceField.current?.setSelectionRange(offset, sourceOffset.current);
  }

  function downloadSource() {
    if (!entry) return;
    const blob = new Blob([entry.source], { type: "text/plain;charset=utf-8" });
    const url = urlsRef.current.create(blob);
    try {
      saveBlobUrl(url, entry.name);
    } finally {
      urlsRef.current.scheduleRevoke(url, 1000);
    }
  }

  const visible = candidates.filter(
    (item) =>
      (filter === "all" || item.language === filter) &&
      `${item.name} ${item.language} ${item.stage}`
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <h2 className="font-medium">{msg("shaderTitle")}</h2>
        <div className="flex flex-wrap items-center gap-1">
          {active && (
            <>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => session.current?.scanDom()}
              >
                <RefreshCw size={14} aria-hidden="true" />
                {msg("shaderScanDom")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={hookEnabled ? "outline" : "ghost"}
                className={hookEnabled ? "border-[#1186ce]" : ""}
                aria-pressed={hookEnabled}
                onClick={() =>
                  void session.current?.setRuntimeHook(!hookEnabled)
                }
              >
                {msg(hookEnabled ? "shaderDisableHook" : "shaderEnableHook")}
              </Button>
              {hookEnabled && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => void session.current?.pollRuntimeHook()}
                >
                  {msg("shaderPullRuntime")}
                </Button>
              )}
            </>
          )}
          <Button
            type="button"
            size="sm"
            variant={active ? "outline" : "default"}
            onClick={() => {
              if (active) session.current?.stop();
              else session.current?.start();
            }}
          >
            <ScanLine size={14} aria-hidden="true" />
            {msg(active ? "stopInspection" : "startInspection")}
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-36 flex-1">
          <Search
            className="pointer-events-none absolute top-2 left-2 text-muted"
            size={14}
            aria-hidden="true"
          />
          <Input
            className="w-full pl-7"
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            aria-label={msg("shaderSearch")}
            placeholder={msg("shaderSearch")}
          />
        </div>
        <div className="flex gap-1">
          {(["all", "glsl", "wgsl"] as const).map((lang) => (
            <Button
              key={lang}
              type="button"
              size="sm"
              variant={filter === lang ? "outline" : "ghost"}
              className={
                filter === lang
                  ? "border-[#1186ce] text-foreground"
                  : "text-muted"
              }
              aria-pressed={filter === lang}
              onClick={() => setFilter(lang)}
            >
              {lang === "all" ? msg("filterAll") : lang.toUpperCase()}
            </Button>
          ))}
        </div>
      </div>

      <div
        className="flex items-center justify-between text-xs text-muted"
        role="status"
      >
        <span>{msg("shaderCount", String(visible.length))}</span>
        <span>
          {msg(active ? "inspectionActive" : "inspectionIdle")}
          {hookEnabled ? ` · ${msg("shaderHookActive")}` : ""}
        </span>
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <div className="min-w-0">
          {visible.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted">
              {msg(active ? "shaderEmpty" : "assetExplorerStatus")}
            </p>
          ) : (
            <ul className="space-y-1.5">
              {visible.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    aria-pressed={selected?.id === item.id}
                    onClick={() => void select(item)}
                    className={`flex w-full flex-col gap-1 rounded-md border p-2 text-left text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      selected?.id === item.id
                        ? "border-[#1186ce] bg-accent"
                        : "border-border hover:bg-accent"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium" title={item.name}>
                        {item.name}
                      </span>
                      <span className="shrink-0 text-[11px] text-muted">
                        {item.language.toUpperCase()} · {item.stage}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-muted">
                      <span>
                        {msg(
                          `shaderSource_${item.sourceKind.replace("-", "_")}`,
                        )}
                      </span>
                      <span>
                        {item.size === null
                          ? msg("sizeUnknown")
                          : `${item.size} B`}{" "}
                        · {msg(`shaderConfidence_${item.confidence}`)}
                      </span>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="min-w-0 space-y-3 border-t border-border pt-3 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-4">
          <h3 className="font-medium">{msg("shaderSourceTitle")}</h3>
          {!selected ? (
            <p className="text-sm text-muted">{msg("shaderSelect")}</p>
          ) : (
            <>
              {!selected.readable && (
                <p className="text-sm text-muted">{msg("bodyUnavailable")}</p>
              )}
              {loading && (
                <p role="status" className="text-sm text-muted">
                  {msg("previewLoading")}
                </p>
              )}
              {error && (
                <p role="status" className="text-sm text-muted">
                  {msg("shaderUnavailable")}
                </p>
              )}
              {entry && (
                <>
                  <dl className="grid grid-cols-2 gap-1 text-xs">
                    <div className="flex justify-between gap-2 border-b border-border py-1">
                      <dt className="text-muted">{msg("shaderLanguage")}</dt>
                      <dd>{entry.language.toUpperCase()}</dd>
                    </div>
                    <div className="flex justify-between gap-2 border-b border-border py-1">
                      <dt className="text-muted">{msg("shaderStage")}</dt>
                      <dd>{entry.stage}</dd>
                    </div>
                    <div className="flex justify-between gap-2 border-b border-border py-1">
                      <dt className="text-muted">{msg("shaderLines")}</dt>
                      <dd>
                        {entry.lines} ({entry.size} B)
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2 border-b border-border py-1">
                      <dt className="text-muted">{msg("shaderVersion")}</dt>
                      <dd>{entry.version ?? "—"}</dd>
                    </div>
                  </dl>

                  {entry.entryPoints.length > 0 && (
                    <p className="text-xs text-muted">
                      {msg("shaderEntryPoints")}: {entry.entryPoints.join(", ")}
                    </p>
                  )}

                  {!!entry.workgroups?.length && (
                    <p className="text-xs text-muted">
                      {msg("shaderWorkgroupSize")} ·{" "}
                      {entry.workgroups.join(" · ")}
                    </p>
                  )}
                  {entry.uniforms.length > 0 && (
                    <div className="space-y-1">
                      <h4 className="text-xs font-medium">
                        {msg("shaderBindings")}
                      </h4>
                      <ul className="max-h-32 space-y-1 overflow-y-auto font-mono text-[11px]">
                        {entry.uniforms.map((u) => (
                          <li
                            key={`${u.kind}-${u.name}-${u.binding ?? ""}`}
                            className="rounded border border-border px-2 py-0.5"
                          >
                            {u.binding ? `${u.binding} ` : `${u.kind} `}
                            {u.type} {u.name}
                            {u.resource && (
                              <span className="text-muted">
                                {" "}
                                · {msg(`shaderResource_${u.resource}`)}
                              </span>
                            )}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {!!entry.parseWarnings?.length && (
                    <ul className="list-inside list-disc text-xs text-muted">
                      {entry.parseWarnings.map((warning) => (
                        <li key={warning}>
                          {msg(`shaderWarning_${warning}`) || warning}
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label
                        htmlFor="shader-source"
                        className="text-xs font-medium"
                      >
                        {entry.name}
                      </label>
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-6 px-2 text-xs"
                          onClick={() => void copySource()}
                        >
                          {copied ? (
                            <Check size={12} aria-hidden="true" />
                          ) : (
                            <Copy size={12} aria-hidden="true" />
                          )}
                          {msg(copied ? "copied" : "copyCode")}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-6 px-2 text-xs"
                          onClick={downloadSource}
                        >
                          <Download size={12} aria-hidden="true" />
                          {msg("exportCode")}
                        </Button>
                      </div>
                    </div>
                    <form
                      className="flex items-center gap-1"
                      onSubmit={(event) => {
                        event.preventDefault();
                        findSource();
                      }}
                    >
                      <Input
                        aria-label={msg("shaderFindSource")}
                        placeholder={msg("shaderFindSource")}
                        value={sourceQuery}
                        maxLength={120}
                        onChange={(event) => {
                          setSourceQuery(event.target.value);
                          setSourceLine(null);
                          sourceOffset.current = 0;
                        }}
                      />
                      <Button
                        size="sm"
                        variant="ghost"
                        type="submit"
                        disabled={!sourceQuery}
                      >
                        {msg("shaderFindNext")}
                      </Button>
                    </form>
                    {sourceLine !== null && (
                      <p className="text-xs text-muted" aria-live="polite">
                        {sourceLine > 0
                          ? msg("shaderFindLine", String(sourceLine))
                          : msg("shaderFindEmpty")}
                      </p>
                    )}
                    <textarea
                      ref={sourceField}
                      id="shader-source"
                      readOnly
                      value={entry.source}
                      rows={10}
                      className="w-full rounded-md border border-input bg-background p-2 font-mono text-xs"
                    />
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
