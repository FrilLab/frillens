import { AssetExplorer } from "./assets/asset-explorer";

export function Panel() {
  return (
    <main className="mx-auto max-w-7xl space-y-4 p-3 sm:p-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-base font-semibold">
          <span className="text-[#1186ce]">Fril</span>Lens
        </h1>
        <p className="text-xs text-muted">
          {chrome.i18n.getMessage("panelDescription")}
        </p>
      </header>
      <AssetExplorer />
    </main>
  );
}
