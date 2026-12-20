import { Copy, Download } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { waitForDownloadCompletion } from "../../lib/assets/native-download";
import {
  exportColors,
  formatColor,
  formatColorList,
} from "../../lib/colors/color-export";
import type { ColorSessionState } from "../../lib/colors/color-session";
import {
  filterColors,
  searchColors,
  sortColors,
} from "../../lib/colors/palette";
import type {
  ColorExportFormat,
  ColorFilter,
  ColorFormat,
  ColorSort,
  PaletteColor,
} from "../../types/color";
import { Button } from "../ui/button";

const msg = (key: string, sub?: string) => chrome.i18n.getMessage(key, sub);

const FILTERS: { value: ColorFilter; label: string }[] = [
  { value: "all", label: "colorFilterAll" },
  { value: "text", label: "colorFilterText" },
  { value: "background", label: "colorFilterBackground" },
  { value: "border", label: "colorFilterBorder" },
  { value: "svg", label: "filterSvg" },
  { value: "effects", label: "colorFilterEffects" },
  { value: "variables", label: "colorFilterVariables" },
];
const SORTS: { value: ColorSort; label: string }[] = [
  { value: "usage", label: "colorSortUsage" },
  { value: "hue", label: "colorSortHue" },
  { value: "lightness", label: "colorSortLightness" },
];
const FORMATS: ColorFormat[] = ["hex", "rgb", "hsl"];
const EXPORTS: { value: ColorExportFormat; label: string }[] = [
  { value: "text", label: "TXT" },
  { value: "json", label: "JSON" },
  { value: "css", label: "CSS" },
];

function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { value: T; text: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <select
      className="h-7 w-full min-w-0 rounded-md border border-input bg-background px-1 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-label={label}
      value={value}
      onChange={(event) => {
        const next = options.find((item) => item.value === event.target.value);
        if (next) onChange(next.value);
      }}
    >
      {options.map((item) => (
        <option key={item.value} value={item.value}>
          {item.text}
        </option>
      ))}
    </select>
  );
}

function details(color: PaletteColor, value: string): string {
  const names = color.variables.length ? color.variables : color.declaredBy;
  return [
    value,
    color.usageCount
      ? msg("colorUsage", String(color.usageCount))
      : msg("colorNotApplied"),
    color.properties.join(", "),
    names.join(", "),
  ]
    .filter(Boolean)
    .join("\n");
}

export function ColorPaletteView({
  state: { palette, scanning },
  query,
  expanded,
}: {
  state: ColorSessionState;
  query: string;
  expanded: boolean;
}) {
  const [filter, setFilter] = useState<ColorFilter>("all");
  const [sort, setSort] = useState<ColorSort>("usage");
  const [format, setFormat] = useState<ColorFormat>("hex");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [exporting, setExporting] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const reset = useRef<ReturnType<typeof setTimeout>>(undefined);
  const mounted = useRef<AbortController>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    mounted.current = controller;
    return () => {
      controller.abort();
      clearTimeout(reset.current);
    };
  }, []);

  const visible = useMemo(
    () =>
      sortColors(
        searchColors(filterColors(palette.colors, filter), query),
        sort,
      ),
    [palette, filter, query, sort],
  );
  // Selection follows the visible list, so hidden colors are never exported.
  const chosen = visible.filter(({ key }) => selected.has(key));
  const output = chosen.length ? chosen : visible;

  function notify(text: string, key: string | null = null) {
    clearTimeout(reset.current);
    setStatus(text);
    setCopied(key);
    reset.current = setTimeout(() => {
      setStatus("");
      setCopied(null);
    }, 1500);
  }

  async function copy(text: string, key: string | null) {
    const signal = mounted.current?.signal;
    let message = "colorCopied";
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      message = "colorCopyFailed";
    }
    if (!signal?.aborted)
      notify(msg(message), message === "colorCopied" ? key : null);
  }

  async function save(type: ColorExportFormat) {
    const signal = mounted.current?.signal;
    setExporting(false);
    const { filename, blob } = exportColors(output, type, format);
    const url = URL.createObjectURL(blob);
    try {
      const id = await chrome.downloads.download({
        url,
        filename,
        conflictAction: "uniquify",
      });
      await waitForDownloadCompletion(id, new AbortController().signal);
      if (!signal?.aborted) notify(msg("exportDownloaded"));
    } catch {
      if (!signal?.aborted) notify(msg("colorExportFailed"));
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function toggle(key: string, checked: boolean) {
    setSelected((previous) => {
      const next = new Set(previous);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  const note = scanning
    ? "colorScanning"
    : palette.limited
      ? "colorLimited"
      : palette.skipped
        ? "colorSkipped"
        : null;

  return (
    <section
      className="space-y-2"
      aria-label={msg("filterColors")}
      data-color-palette=""
    >
      <div className="grid grid-cols-3 gap-1.5">
        <Choice
          label={msg("colorFilterLabel")}
          value={filter}
          options={FILTERS.map(({ value, label }) => ({
            value,
            text: msg(label),
          }))}
          onChange={setFilter}
        />
        <Choice
          label={msg("assetSortLabel")}
          value={sort}
          options={SORTS.map(({ value, label }) => ({
            value,
            text: msg(label),
          }))}
          onChange={setSort}
        />
        <Choice
          label={msg("colorFormatLabel")}
          value={format}
          options={FORMATS.map((value) => ({
            value,
            text: value.toUpperCase(),
          }))}
          onChange={setFormat}
        />
      </div>
      <div className="flex min-h-7 items-center justify-between gap-2">
        <p className="min-w-0 text-xs text-muted" data-color-count="">
          {msg("colorCount", String(visible.length))}
        </p>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!output.length}
            onClick={() => void copy(formatColorList(output, format), null)}
          >
            <Copy size={13} aria-hidden="true" />
            {chosen.length
              ? msg("colorCopySelected", String(chosen.length))
              : msg("colorCopyAll")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!output.length}
            aria-expanded={exporting}
            onClick={() => setExporting((open) => !open)}
          >
            <Download size={13} aria-hidden="true" />
            {msg("colorExport")}
          </Button>
        </div>
      </div>
      {exporting && output.length > 0 && (
        <fieldset
          className="m-0 flex justify-end gap-1 border-0 p-0"
          aria-label={msg("colorExport")}
        >
          {EXPORTS.map(({ value, label }) => (
            <Button
              key={value}
              type="button"
              size="sm"
              variant="filter"
              onClick={() => void save(value)}
            >
              {label}
            </Button>
          ))}
        </fieldset>
      )}
      {visible.length ? (
        <ul
          className={`m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(84px,1fr))] gap-2 p-0.5 ${expanded ? "" : "max-h-72 overflow-y-auto"}`}
        >
          {visible.map((color) => {
            const value = formatColor(color, format);
            const checked = selected.has(color.key);
            return (
              <li key={color.key} className="relative min-w-0">
                <button
                  type="button"
                  className="block w-full rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-color={color.css}
                  aria-label={msg("colorCopyValue", value)}
                  title={details(color, value)}
                  onClick={() => void copy(value, color.key)}
                >
                  <span className="color-checkerboard block h-11 overflow-hidden rounded-md border border-border">
                    <span
                      className="block size-full"
                      style={{ backgroundColor: color.css }}
                    />
                  </span>
                  <span className="mt-1 block break-words font-mono text-[10px] leading-tight">
                    {copied === color.key ? msg("colorCopied") : value}
                  </span>
                </button>
                <input
                  type="checkbox"
                  className="absolute top-1 left-1 m-0 size-3.5 accent-[#1186ce]"
                  aria-label={msg("colorSelect", value)}
                  checked={checked}
                  onChange={(event) => toggle(color.key, event.target.checked)}
                />
              </li>
            );
          })}
        </ul>
      ) : (
        !scanning && (
          <p className="py-4 text-center text-xs text-muted">
            {msg("colorEmpty")}
          </p>
        )
      )}
      {note && <p className="text-[11px] text-muted">{msg(note)}</p>}
      <p role="status" className="sr-only">
        {status}
      </p>
    </section>
  );
}
