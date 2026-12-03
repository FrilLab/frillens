import { useMemo } from "react";
import type { SvgSprite } from "../../lib/assets/svg/resolver";

export function SvgSpritePreview({ sprite }: { sprite: SvgSprite }) {
  const grid = useMemo(
    () => sprite.preview() ?? sprite.preview(128) ?? sprite.preview(12, 6),
    [sprite],
  );
  const msg = (key: string) => chrome.i18n.getMessage(key);

  return (
    <div className="space-y-1">
      <div className="asset-preview-background max-h-80 overflow-auto rounded-sm">
        {grid ? (
          <img
            alt={msg("previewTitle")}
            className="block h-auto w-full"
            src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(grid.source)}`}
          />
        ) : (
          <p role="status" className="p-2 text-xs">
            {msg("statusRenderingFailed")}
          </p>
        )}
      </div>
      {grid && grid.count < sprite.count && (
        <p className="text-xs text-muted">
          {msg("previewTitle")} · {grid.count}/{sprite.count}{" "}
          {msg("spriteSymbols")}
        </p>
      )}
    </div>
  );
}
