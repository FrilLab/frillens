import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  MOTION_SCAN_DOCUMENT,
  MOTION_SCAN_SELECTED,
  parseCubicBezier,
  parseMotionSnapshot,
  reconstructMotionCss,
} from "../../lib/motion/inspect";
import { createTrackedTimers } from "../../lib/runtime/session";
import type { MotionAnimation, MotionSnapshot } from "../../types/motion";
import { Button } from "../ui/button";

const msg = (key: string, sub?: string) => chrome.i18n.getMessage(key, sub);

function EasingPreview({ easing }: { easing: string }) {
  const points = parseCubicBezier(easing);
  if (!points) {
    return (
      <p className="text-xs text-muted">
        {msg("motionEasingLabel")}: {easing}
      </p>
    );
  }
  const [x1, y1, x2, y2] = points;
  const toX = (x: number) => 12 + x * 76;
  const toY = (y: number) => 88 - y * 76;
  return (
    <div className="flex items-center gap-3">
      <svg
        viewBox="0 0 100 100"
        className="h-20 w-20 shrink-0 rounded-md border border-border bg-accent/40"
        role="img"
        aria-label={`${msg("motionEasingLabel")}: ${easing}`}
      >
        <line
          x1="12"
          y1="88"
          x2="88"
          y2="12"
          stroke="currentColor"
          strokeOpacity="0.2"
          strokeDasharray="3 3"
        />
        <line
          x1="12"
          y1="88"
          x2={toX(x1)}
          y2={toY(y1)}
          stroke="#1186ce"
          strokeOpacity="0.45"
          strokeWidth="1.5"
        />
        <line
          x1="88"
          y1="12"
          x2={toX(x2)}
          y2={toY(y2)}
          stroke="#1186ce"
          strokeOpacity="0.45"
          strokeWidth="1.5"
        />
        <path
          d={`M 12 88 C ${toX(x1)} ${toY(y1)}, ${toX(x2)} ${toY(y2)}, 88 12`}
          fill="none"
          stroke="#1186ce"
          strokeWidth="2.5"
          strokeLinecap="round"
        />
        <circle cx={toX(x1)} cy={toY(y1)} r="3" fill="#ffcd49" />
        <circle cx={toX(x2)} cy={toY(y2)} r="3" fill="#ffcd49" />
      </svg>
      <div className="space-y-1 text-xs">
        <div className="font-medium">{msg("motionEasingLabel")}</div>
        <code className="block break-all text-muted">{easing}</code>
      </div>
    </div>
  );
}

function TimelineBar({ animation }: { animation: MotionAnimation }) {
  const delay = Math.max(0, animation.delayMs);
  const duration = Math.max(1, animation.durationMs);
  const total = delay + duration;
  const delayPct = (delay / total) * 100;
  const durationPct = (duration / total) * 100;
  const progressPct =
    animation.progress === null
      ? null
      : delayPct + animation.progress * durationPct;

  return (
    <div className="space-y-1">
      <div className="flex justify-between text-[11px] text-muted">
        <span>
          {msg("motionDelay")}: {animation.delayMs}ms
        </span>
        <span>
          {msg("motionDuration")}: {animation.durationMs}ms
        </span>
      </div>
      <div className="relative h-3 w-full overflow-hidden rounded-sm border border-border bg-accent">
        {delayPct > 0 && (
          <div
            className="absolute inset-y-0 left-0 bg-muted/30"
            style={{ width: `${delayPct}%` }}
          />
        )}
        <div
          className="absolute inset-y-0 bg-[#1186ce]/75"
          style={{ left: `${delayPct}%`, width: `${durationPct}%` }}
        />
        {progressPct !== null && (
          <div
            className="absolute inset-y-0 w-0.5 bg-[#ffcd49]"
            style={{ left: `${Math.min(100, Math.max(0, progressPct))}%` }}
          />
        )}
      </div>
    </div>
  );
}

export function MotionInspector() {
  const [snapshot, setSnapshot] = useState<MotionSnapshot | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [copied, setCopied] = useState(false);
  const revision = useRef(0);
  const evalTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timersRef = useRef(createTrackedTimers());

  useEffect(() => {
    const timers = timersRef.current;
    function reset() {
      revision.current += 1;
      timers.clear(evalTimer.current);
      evalTimer.current = null;
      setSnapshot(null);
      setSelectedId(null);
      setBusy(false);
      setError(false);
    }
    chrome.devtools.network.onNavigated.addListener(reset);
    return () => {
      chrome.devtools.network.onNavigated.removeListener(reset);
      reset();
      timers.dispose();
    };
  }, []);

  function inspect(scope: "selected" | "document") {
    const current = ++revision.current;
    timersRef.current.clear(evalTimer.current);
    setSnapshot(null);
    setSelectedId(null);
    setError(false);
    setBusy(true);
    evalTimer.current = timersRef.current.set(() => {
      if (revision.current !== current) return;
      revision.current += 1;
      setBusy(false);
      setError(true);
    }, 10000);

    chrome.devtools.inspectedWindow.eval(
      scope === "selected" ? MOTION_SCAN_SELECTED : MOTION_SCAN_DOCUMENT,
      (result: unknown, exception: unknown) => {
        if (revision.current !== current) return;
        timersRef.current.clear(evalTimer.current);
        evalTimer.current = null;
        setBusy(false);
        const parsed = exception ? null : parseMotionSnapshot(result);
        setSnapshot(parsed);
        setSelectedId(parsed?.animations[0]?.id ?? null);
        setError(!parsed);
        evalTimer.current = timersRef.current.set(
          () => {
            if (revision.current === current) {
              setSnapshot(null);
              setSelectedId(null);
            }
          },
          10 * 60 * 1000,
        );
      },
    );
  }

  const selected =
    snapshot?.animations.find((item) => item.id === selectedId) ?? null;
  const reconstructedCss = selected ? reconstructMotionCss(selected) : "";

  async function copyCss() {
    if (!reconstructedCss) return;
    try {
      await navigator.clipboard.writeText(reconstructedCss);
      setCopied(true);
      timersRef.current.set(() => setCopied(false), 1500);
    } catch {}
  }

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <h2 className="font-medium">{msg("motionTitle")}</h2>
        <div className="flex flex-wrap items-center gap-1">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => inspect("selected")}
          >
            {msg("motionInspectSelected")}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy}
            onClick={() => inspect("document")}
          >
            {msg("motionScanDocument")}
          </Button>
        </div>
      </div>

      <p className="text-xs text-muted">{msg("motionHint")}</p>
      {busy && <p role="status">{msg("previewLoading")}</p>}
      {error && <p role="status">{msg("motionUnavailable")}</p>}

      {snapshot && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
            <span>
              {msg("motionSummary", String(snapshot.animations.length))} ·{" "}
              {msg(
                "motionTransitionCount",
                String(snapshot.transitions.length),
              )}
            </span>
            <span>
              {msg(
                snapshot.reducedMotion ? "motionReducedOn" : "motionReducedOff",
              )}
            </span>
          </div>

          {snapshot.animations.length === 0 &&
          snapshot.transitions.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted">
              {msg("motionEmpty")}
            </p>
          ) : (
            <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
              <div className="space-y-3 min-w-0">
                {snapshot.animations.length > 0 && (
                  <ul className="space-y-1.5">
                    {snapshot.animations.map((anim) => (
                      <li key={anim.id}>
                        <button
                          type="button"
                          aria-pressed={selected?.id === anim.id}
                          onClick={() => setSelectedId(anim.id)}
                          className={`flex w-full flex-col gap-1 rounded-md border p-2 text-left text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                            selected?.id === anim.id
                              ? "border-[#1186ce] bg-accent"
                              : "border-border hover:bg-accent"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate font-medium">
                              {anim.name}
                            </span>
                            <span className="shrink-0 text-[11px] text-muted">
                              {anim.playState}
                            </span>
                          </div>
                          <div className="flex items-center justify-between text-[11px] text-muted">
                            <span>
                              &lt;{anim.targetTag}&gt; · {anim.kind}
                            </span>
                            <span>{anim.durationMs}ms</span>
                          </div>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}

                {snapshot.transitions.length > 0 && (
                  <div className="space-y-1.5">
                    <h3 className="text-xs font-medium">
                      {msg("motionTransitionsTitle")}
                    </h3>
                    <ul className="space-y-1 text-xs">
                      {snapshot.transitions.map((tr) => (
                        <li
                          key={`${tr.targetTag}-${tr.property}-${tr.durationMs}-${tr.delayMs}-${tr.easing}`}
                          className="flex justify-between gap-2 rounded border border-border px-2 py-1"
                        >
                          <span className="truncate">
                            &lt;{tr.targetTag}&gt; · {tr.property}
                          </span>
                          <span className="shrink-0 text-muted">
                            {tr.durationMs}ms ({tr.easing})
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>

              <div className="min-w-0 space-y-3 border-t border-border pt-3 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-4">
                {!selected ? (
                  <p className="text-sm text-muted">
                    {msg("motionSelectAnimation")}
                  </p>
                ) : (
                  <>
                    <div className="flex items-center justify-between gap-2 border-b border-border pb-2 text-sm">
                      <span className="font-medium">{selected.name}</span>
                      <span className="text-xs text-muted">
                        {selected.playState}
                        {selected.progress !== null
                          ? ` · ${Math.round(selected.progress * 100)}%`
                          : ""}
                      </span>
                    </div>

                    <TimelineBar animation={selected} />
                    <EasingPreview easing={selected.easing} />

                    <dl className="grid grid-cols-2 gap-1 text-xs">
                      <div className="flex justify-between gap-2 border-b border-border py-1">
                        <dt className="text-muted">
                          {msg("motionIterations")}
                        </dt>
                        <dd>{String(selected.iterations)}</dd>
                      </div>
                      <div className="flex justify-between gap-2 border-b border-border py-1">
                        <dt className="text-muted">{msg("motionDirection")}</dt>
                        <dd>{selected.direction}</dd>
                      </div>
                      <div className="flex justify-between gap-2 border-b border-border py-1">
                        <dt className="text-muted">{msg("motionFillMode")}</dt>
                        <dd>{selected.fillMode}</dd>
                      </div>
                      <div className="flex justify-between gap-2 border-b border-border py-1">
                        <dt className="text-muted">
                          {msg("motionCurrentTime")}
                        </dt>
                        <dd>
                          {selected.currentTimeMs === null
                            ? "—"
                            : `${selected.currentTimeMs}ms`}
                        </dd>
                      </div>
                    </dl>

                    {selected.keyframes.length > 0 && (
                      <div className="space-y-1">
                        <h4 className="text-xs font-medium">
                          {msg("motionKeyframes")}
                        </h4>
                        <ul className="max-h-40 space-y-1 overflow-y-auto text-xs">
                          {selected.keyframes.map((kf) => (
                            <li
                              key={`${kf.offset ?? "auto"}-${kf.easing}-${Object.entries(
                                kf.properties,
                              )
                                .map(([k, v]) => `${k}=${v}`)
                                .join(";")}`}
                              className="rounded border border-border p-1.5 font-mono text-[11px]"
                            >
                              <div className="flex justify-between text-muted">
                                <span>
                                  {kf.offset === null
                                    ? "auto"
                                    : `${Math.round(kf.offset * 10000) / 100}%`}
                                </span>
                                <span>{kf.easing}</span>
                              </div>
                              {Object.entries(kf.properties).map(([p, v]) => (
                                <div key={p}>{`${p}: ${v};`}</div>
                              ))}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    <div className="space-y-1">
                      <div className="flex items-center justify-between">
                        <label
                          htmlFor="motion-css"
                          className="text-xs font-medium"
                        >
                          {msg("motionReconstructedCss")}
                        </label>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-6 px-2 text-xs"
                          onClick={() => void copyCss()}
                        >
                          {copied ? (
                            <Check size={12} aria-hidden="true" />
                          ) : (
                            <Copy size={12} aria-hidden="true" />
                          )}
                          {msg(copied ? "copied" : "copyCode")}
                        </Button>
                      </div>
                      <textarea
                        id="motion-css"
                        readOnly
                        value={reconstructedCss}
                        rows={7}
                        className="w-full rounded-md border border-input bg-background p-2 font-mono text-xs"
                      />
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

          {snapshot.inaccessibleKeyframes > 0 && (
            <p className="text-xs text-muted">
              {msg("inaccessibleRules", String(snapshot.inaccessibleKeyframes))}
            </p>
          )}
          <p className="text-xs text-muted">{msg("motionNotice")}</p>
        </div>
      )}
    </section>
  );
}
