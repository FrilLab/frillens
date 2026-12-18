import { Box, CodeXml, Image, Search, Type } from "lucide-react";

const msg = (key: string) => chrome.i18n.getMessage(key);

export function DetectionEmptyState() {
  return (
    <section
      data-detection-empty=""
      className="mx-auto flex max-w-xs flex-col items-center gap-3 px-3 py-6 text-center"
      aria-label={msg("popupIdleTitle")}
    >
      <div aria-hidden="true" className="relative mb-1 mr-3">
        <div className="w-32 overflow-hidden rounded-lg border border-border bg-background">
          <div className="flex items-center gap-1 border-b border-border bg-accent px-2 py-1.5">
            <span className="size-1.5 rounded-full bg-[#1186ce]" />
            <span className="size-1.5 rounded-full bg-border" />
            <span className="size-1.5 rounded-full bg-border" />
          </div>
          <div className="grid grid-cols-2 gap-1.5 p-2">
            <div className="flex h-8 items-center justify-center rounded bg-accent text-[#1186ce]">
              <Image size={19} strokeWidth={1.5} />
            </div>
            <div className="flex h-8 items-center justify-center rounded bg-accent text-muted">
              <CodeXml size={19} strokeWidth={1.5} />
            </div>
            <div className="flex h-8 items-center justify-center rounded bg-accent text-muted">
              <Box size={19} strokeWidth={1.5} />
            </div>
            <div className="flex h-8 items-center justify-center rounded bg-accent text-muted">
              <Type size={19} strokeWidth={1.5} />
            </div>
          </div>
        </div>
        <div className="absolute -right-3 -bottom-1 flex size-9 items-center justify-center rounded-full border-2 border-[#ffcd49] bg-background text-foreground">
          <Search size={19} strokeWidth={1.75} />
        </div>
      </div>
      <div className="space-y-1">
        <h2 className="text-sm font-semibold">{msg("popupIdleTitle")}</h2>
        <p className="text-xs leading-relaxed text-muted">
          {msg("popupIdleHint")}
        </p>
        <p className="text-xs leading-relaxed text-muted">
          {msg("popupIdleNext")}
        </p>
      </div>
    </section>
  );
}
