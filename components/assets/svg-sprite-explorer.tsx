import { Download } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { assertExportable, saveBlobUrl } from "../../lib/assets/export";
import { formatAssetBytes } from "../../lib/assets/metadata";
import type { SvgSprite } from "../../lib/assets/svg/resolver";
import { createAssetZip, MAX_BATCH_FILES, type ZipEntry } from "../../lib/assets/zip";
import { ObjectUrlRegistry } from "../../lib/runtime/object-url";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

const PAGE_SIZE = 20;
const msg = (key: string) => chrome.i18n.getMessage(key);
const filename = (id: string) => `sprite-${id.slice(0, 80)}.svg`;

export function SvgSpriteExplorer({ sprite }: { sprite: SvgSprite }) {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [dark, setDark] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const revision = useRef(0);
  const urlsRef = useRef(new ObjectUrlRegistry());
  const filtered = useMemo(
    () =>
      sprite.symbols.filter((symbol) =>
        symbol.id.toLowerCase().includes(query.trim().toLowerCase()),
      ),
    [sprite, query],
  );
  const visible = useMemo(
    () =>
      filtered
        .slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)
        .map((symbol) => ({ ...symbol, code: sprite.extract(symbol.id) })),
    [filtered, page, sprite],
  );
  const available = visible.filter((symbol) => symbol.code);
  const all =
    available.length > 0 &&
    available.every((symbol) => selected.includes(symbol.id));
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));

  useEffect(() => {
    const urls = urlsRef.current;
    return () => {
      revision.current += 1;
      urls.dispose();
    };
  }, []);

  async function download(ids: string[]) {
    if (busy || !ids.length || ids.length > MAX_BATCH_FILES) return;
    const current = ++revision.current;
    setBusy(true);
    setError(false);
    try {
      const entries: ZipEntry[] = [];
      for (const id of ids) {
        const code = sprite.extract(id);
        if (!code) throw new Error("symbol unavailable");
        const bytes = new TextEncoder().encode(code);
        await assertExportable(new Blob([bytes], { type: "image/svg+xml" }));
        if (current !== revision.current) return;
        entries.push({ name: filename(id), bytes });
      }
      const first = entries[0];
      if (!first) return;
      const blob =
        entries.length === 1
          ? new Blob([first.bytes], { type: "image/svg+xml" })
          : createAssetZip(entries);
      const url = urlsRef.current.create(blob);
      try {
        saveBlobUrl(
          url,
          entries.length === 1 ? first.name : "frillens-symbols.zip",
        );
      } finally {
        urlsRef.current.scheduleRevoke(url, 30000);
      }
    } catch {
      if (current === revision.current) setError(true);
    } finally {
      if (current === revision.current) setBusy(false);
    }
  }

  return (
    <section className="space-y-2 rounded-md border border-border p-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium">
          SVG Sprite · {sprite.symbols.length} {msg("spriteSymbols")}
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => setDark((value) => !value)}
        >
          {msg(dark ? "spriteLightBackground" : "spriteDarkBackground")}
        </Button>
      </div>
      <Input
        value={query}
        placeholder={msg("spriteSearch")}
        aria-label={msg("spriteSearch")}
        onChange={(event) => {
          setQuery(event.target.value);
          setPage(0);
        }}
      />
      <div className="flex items-center justify-between gap-2">
        <label className="flex items-center gap-1 text-xs text-muted">
          <input
            type="checkbox"
            checked={all}
            disabled={busy || !available.length}
            onChange={(event) => {
              const ids = available.map((symbol) => symbol.id);
              const checked = event.target.checked;
              setSelected((previous) =>
                checked
                  ? [...new Set([...previous, ...ids])].slice(0, MAX_BATCH_FILES)
                  : previous.filter((id) => !ids.includes(id)),
              );
            }}
          />
          {msg("selectVisible")} · {selected.length}/{MAX_BATCH_FILES}
        </label>
        <Button
          type="button"
          size="sm"
          disabled={busy || !selected.length}
          onClick={() => void download(selected)}
        >
          <Download size={13} aria-hidden="true" />
          {msg("downloadAsset")}
          {selected.length > 1 ? " (ZIP)" : ""}
        </Button>
      </div>
      {error && (
        <p role="status" className="text-xs text-muted">
          {msg("batchDownloadFailed")}
        </p>
      )}
      <div className="grid max-h-64 grid-cols-2 gap-1.5 overflow-auto">
        {visible.map((symbol) => (
          <label
            key={symbol.id}
            className="flex min-w-0 flex-col gap-1 rounded-sm border border-border p-1.5"
          >
            <span className="flex items-center gap-1">
              <input
                type="checkbox"
                aria-label={symbol.id}
                checked={selected.includes(symbol.id)}
                disabled={
                  busy ||
                  !symbol.code ||
                  (!selected.includes(symbol.id) &&
                    selected.length >= MAX_BATCH_FILES)
                }
                onChange={(event) => {
                  const checked = event.target.checked;
                  setSelected((previous) =>
                    checked
                      ? [...previous, symbol.id].slice(0, MAX_BATCH_FILES)
                      : previous.filter((id) => id !== symbol.id),
                  );
                }}
              />
              <span className="truncate text-xs" title={symbol.id}>
                {symbol.id}
              </span>
            </span>
            <span
              className="flex h-12 items-center justify-center rounded-sm"
              style={{ backgroundColor: dark ? "#262626" : "#ffffff" }}
            >
              {symbol.code ? (
                <img
                  alt=""
                  className="h-10 w-10 object-contain"
                  src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(symbol.code)}`}
                />
              ) : (
                <span className="text-xs text-muted">
                  {msg("statusRenderingFailed")}
                </span>
              )}
            </span>
            <span className="text-[10px] text-muted">
              SVG · {symbol.width} × {symbol.height} ·{" "}
              {symbol.code
                ? formatAssetBytes(new TextEncoder().encode(symbol.code).length)
                : "—"}
            </span>
          </label>
        ))}
      </div>
      <div className="flex items-center justify-between gap-1 text-xs">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={page === 0}
          onClick={() => setPage((value) => value - 1)}
        >
          {msg("spritePrevious")}
        </Button>
        <span className="text-muted">
          {filtered.length} · {page + 1}/{pageCount}
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={page + 1 >= pageCount}
          onClick={() => setPage((value) => value + 1)}
        >
          {msg("spriteNext")}
        </Button>
      </div>
    </section>
  );
}
