import { Search, SlidersHorizontal } from "lucide-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

const msg = (key: string) => chrome.i18n.getMessage(key);

export function AssetSearchBar({
  query,
  label,
  onQueryChange,
  refinement,
}: {
  query: string;
  label: string;
  onQueryChange: (query: string) => void;
  /** Omitted for categories without file metadata. */
  refinement?:
    | { open: boolean; active: boolean; onToggle: () => void }
    | undefined;
}) {
  return (
    <div className="flex items-center gap-1.5">
      <div className="relative flex-1">
        <Search
          className="pointer-events-none absolute top-2 left-2 text-muted"
          size={13}
          aria-hidden="true"
        />
        <Input
          className="h-7 w-full pl-7 text-xs"
          type="search"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          aria-label={label}
          placeholder={label}
        />
      </div>
      {refinement && (
        <Button
          type="button"
          size="icon"
          variant="filter"
          className="size-7 shrink-0"
          aria-label={msg("assetFilterAndSort")}
          aria-expanded={refinement.open}
          aria-pressed={refinement.active}
          onClick={refinement.onToggle}
        >
          <SlidersHorizontal size={14} aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}
