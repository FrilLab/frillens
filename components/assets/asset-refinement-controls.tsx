import {
  type AssetRefinement,
  type AssetSort,
  DEFAULT_ASSET_REFINEMENT,
} from "../../lib/assets/asset-refinement";
import { Button } from "../ui/button";

const msg = (key: string) => chrome.i18n.getMessage(key);

const selectClass =
  "h-7 w-full min-w-0 rounded-md border border-input bg-background px-1 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

const sortOptions: { value: AssetSort; label: string }[] = [
  { value: "discovered", label: "assetSortDiscovered" },
  { value: "name-asc", label: "assetSortNameAsc" },
  { value: "name-desc", label: "assetSortNameDesc" },
  { value: "size-desc", label: "assetSortSizeDesc" },
  { value: "size-asc", label: "assetSortSizeAsc" },
  { value: "resolution-desc", label: "assetSortResolutionDesc" },
  { value: "resolution-asc", label: "assetSortResolutionAsc" },
  { value: "declared-width-desc", label: "assetSortDeclaredWidthDesc" },
  { value: "triangles-desc", label: "assetSortTrianglesDesc" },
];

export function AssetRefinementControls({
  value,
  formats,
  disabled,
  onChange,
}: {
  value: AssetRefinement;
  formats: readonly string[];
  disabled: boolean;
  onChange: (next: AssetRefinement) => void;
}) {
  const availableFormats = [
    ...new Set([...formats, ...(value.format === "all" ? [] : [value.format])]),
  ].sort();
  return (
    <div className="space-y-2 rounded-md border border-border p-2">
      <div className="grid grid-cols-2 gap-2">
        <label className="min-w-0 space-y-1 text-xs text-muted">
          <span>{msg("assetFilterFormat")}</span>
          <select
            className={selectClass}
            value={value.format}
            disabled={disabled}
            onChange={(event) =>
              onChange({ ...value, format: event.target.value })
            }
          >
            <option value="all">{msg("filterAll")}</option>
            {availableFormats.map((format) => (
              <option key={format} value={format}>
                {format === "unknown"
                  ? msg("assetFilterUnknownFormat")
                  : format.toUpperCase()}
              </option>
            ))}
          </select>
        </label>
        <label className="min-w-0 space-y-1 text-xs text-muted">
          <span>{msg("assetFilterResolution")}</span>
          <select
            className={selectClass}
            value={value.resolution}
            disabled={disabled}
            onChange={(event) =>
              onChange({ ...value, resolution: event.target.value })
            }
          >
            <option value="all">{msg("filterAll")}</option>
            <option value="unknown">
              {msg("assetFilterUnknownResolution")}
            </option>
            {[128, 256, 512, 720, 1080, 2160].map((pixels) => (
              <option key={pixels} value={pixels}>
                ≥ {pixels} × {pixels} px
              </option>
            ))}
          </select>
        </label>
        <label className="min-w-0 space-y-1 text-xs text-muted">
          <span>{msg("assetFilterSize")}</span>
          <select
            className={selectClass}
            value={value.size}
            disabled={disabled}
            onChange={(event) =>
              onChange({ ...value, size: event.target.value })
            }
          >
            <option value="all">{msg("filterAll")}</option>
            <option value="unknown">{msg("sizeUnknown")}</option>
            <option value="10">≥ 10 KiB</option>
            <option value="100">≥ 100 KiB</option>
            <option value="1024">≥ 1 MiB</option>
            <option value="5120">≥ 5 MiB</option>
          </select>
        </label>
        <label className="min-w-0 space-y-1 text-xs text-muted">
          <span>{msg("assetSortLabel")}</span>
          <select
            className={selectClass}
            value={value.sort}
            disabled={disabled}
            onChange={(event) =>
              onChange({ ...value, sort: event.target.value as AssetSort })
            }
          >
            {sortOptions.map(({ value, label }) => (
              <option key={value} value={value}>
                {msg(label)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="flex items-center justify-between gap-2">
        <p className="text-[11px] text-muted">
          {msg("assetFilterMetadataHint")}
        </p>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="shrink-0"
          disabled={disabled}
          onClick={() => onChange(DEFAULT_ASSET_REFINEMENT)}
        >
          {msg("assetFilterReset")}
        </Button>
      </div>
    </div>
  );
}
