import { useEffect, useRef, useState } from "react";
import type { FontDetails } from "../../types/font";
import { Input } from "../ui/input";

const msg = (key: string) => chrome.i18n.getMessage(key);

export default function FontPreview({
  blob,
  details,
}: {
  blob: Blob;
  details: FontDetails;
}) {
  const iframe = useRef<HTMLIFrameElement>(null);
  const [doc, setDoc] = useState<Document | null>(null);
  const [family, setFamily] = useState("");
  const [size, setSize] = useState(32);
  // Icon fonts and subset fonts may not contain the localized pangram.
  // Start with parser-confirmed characters instead of system fallback text.
  const [sample, setSample] = useState(details.sampleCoverage);
  const [axes, setAxes] = useState<Record<string, number>>({});
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!doc) return;
    const view = doc.defaultView as (Window & typeof globalThis) | null;
    if (!view) return;
    let disposed = false;
    let face: FontFace | undefined;
    const name = `FrillensPreview-${crypto.randomUUID()}`;
    void blob
      .arrayBuffer()
      .then(async (bytes) => {
        if (disposed) return;
        const candidate = new view.FontFace(name, bytes);
        await candidate.load();
        if (disposed) return;
        face = candidate;
        doc.fonts.add(candidate);
        setFamily(name);
      })
      .catch(() => {
        if (!disposed) setFailed(true);
      });
    return () => {
      disposed = true;
      if (face) doc.fonts.delete(face);
      doc.body?.replaceChildren();
    };
  }, [blob, doc]);

  useEffect(() => {
    if (!doc || !family) return;
    doc.body.textContent = sample;
    doc.body.style.fontSynthesis = "none";
    doc.body.style.fontFamily = `"${family}"`;
    doc.body.style.fontSize = `${size}px`;
    doc.body.style.fontVariationSettings =
      details.axes
        .map(({ tag, default: amount }) => `"${tag}" ${axes[tag] ?? amount}`)
        .join(", ") || "normal";
  }, [axes, details.axes, doc, family, sample, size]);

  return (
    <section className="space-y-2" aria-label={msg("fontPreview")}>
      <iframe
        ref={iframe}
        title={msg("fontPreview")}
        sandbox="allow-same-origin"
        className="h-28 w-full rounded border border-border bg-white"
        srcDoc={
          '<!doctype html><meta charset="utf-8"><body style="color:#171717;margin:12px;white-space:pre-wrap;overflow-wrap:anywhere"></body>'
        }
        onLoad={() => setDoc(iframe.current?.contentDocument ?? null)}
      />
      {failed && (
        <p role="status" className="text-xs text-muted">
          {msg("fontPreviewUnavailable")}
        </p>
      )}
      <Input
        aria-label={msg("fontSampleLabel")}
        maxLength={256}
        value={sample}
        onChange={(event) => setSample(event.currentTarget.value)}
      />
      <label className="flex items-center gap-2 text-xs">
        {msg("fontSize")}
        <input
          type="range"
          min={12}
          max={96}
          value={size}
          onChange={(event) => setSize(Number(event.currentTarget.value))}
        />
        {size} px
      </label>
      {details.axes.map((axis) => (
        <label key={axis.tag} className="flex items-center gap-2 text-xs">
          {axis.tag}
          <input
            type="range"
            min={axis.min}
            max={axis.max}
            step={0.01}
            value={axes[axis.tag] ?? axis.default}
            onChange={(event) =>
              setAxes({
                ...axes,
                [axis.tag]: Number(event.currentTarget.value),
              })
            }
          />
          {axes[axis.tag] ?? axis.default}
        </label>
      ))}
      <dl className="grid grid-cols-2 gap-1 text-xs">
        {[
          ["fontFamily", details.family],
          ["fontFullName", details.fullName],
          ["fontPostscript", details.postscript],
          ["fontFontWidth", details.width],
          ["fontFontMetrics", `${details.ascent} / ${details.descent}`],
          ["fontStyle", details.style],
          ["fontWeight", details.weight],
          ["fontGlyphs", details.glyphs],
          ["fontUnits", details.unitsPerEm],
          ["fontCoverage", details.sampleCoverage],
          ["fontLicense", details.license],
        ]
          .filter(([, value]) => value)
          .map(([label, value]) => (
            <div className="contents" key={label}>
              <dt className="text-muted">{msg(String(label))}</dt>
              <dd className="break-words">{value}</dd>
            </div>
          ))}
      </dl>
    </section>
  );
}
