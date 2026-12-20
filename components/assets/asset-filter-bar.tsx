import { ChevronDown, ChevronUp } from "lucide-react";
import { useState } from "react";
import {
  type AssetFilter,
  visibleAssetFilters,
} from "../../lib/assets/asset-filter";
import { Button } from "../ui/button";

const filters: { key: AssetFilter; label: string; tooltip?: string }[] = [
  { key: "all", label: "filterAll" },
  { key: "image", label: "filterImage" },
  {
    key: "animation",
    label: "filterAnimated",
    tooltip: "filterAnimatedTooltip",
  },
  { key: "vector", label: "filterSvg" },
  { key: "model", label: "filterModel" },
  { key: "texture", label: "filterTexture" },
  { key: "materials", label: "filterMaterials" },
  { key: "font", label: "filterFont" },
  {
    key: "sequences",
    label: "filterSequences",
    tooltip: "filterSequencesTooltip",
  },
  { key: "colors", label: "filterColors" },
];

const msg = (key: string) => chrome.i18n.getMessage(key);

export function AssetFilterBar({
  available,
  allowed,
  active,
  onSelect,
}: {
  available: ReadonlySet<AssetFilter>;
  allowed: ReadonlySet<AssetFilter>;
  active: AssetFilter;
  onSelect: (key: AssetFilter) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const visible = visibleAssetFilters(filters, available, expanded, allowed);
  const hasHidden = filters.some(
    ({ key }) => allowed.has(key) && !available.has(key),
  );
  const toggleLabel = msg(expanded ? "filterCollapse" : "filterExpand");
  return (
    <div className="flex items-start gap-1" data-asset-filters="">
      <div className="flex min-w-0 flex-1 flex-wrap gap-1">
        {visible.map((item) => (
          <Button
            key={item.key}
            type="button"
            size="sm"
            variant="filter"
            className="h-6 px-1.5 text-xs"
            {...(item.tooltip ? { tooltip: msg(item.tooltip) } : {})}
            aria-pressed={active === item.key}
            disabled={!available.has(item.key)}
            onClick={() => {
              if (active !== item.key && available.has(item.key)) {
                onSelect(item.key);
              }
            }}
          >
            {msg(item.label)}
          </Button>
        ))}
      </div>
      {hasHidden && (
        <Button
          type="button"
          variant="filter"
          size="icon"
          className="size-6 shrink-0"
          aria-expanded={expanded}
          aria-label={toggleLabel}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? (
            <ChevronUp size={14} aria-hidden="true" />
          ) : (
            <ChevronDown size={14} aria-hidden="true" />
          )}
        </Button>
      )}
    </div>
  );
}
