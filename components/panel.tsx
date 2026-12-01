import { AssetExplorer } from "./assets/asset-explorer";

export function Panel() {
  return (
    <main className="mx-auto max-w-3xl space-y-4 p-6">
      <header className="space-y-2">
        <h1 className="text-xl font-semibold">
          {chrome.i18n.getMessage("extensionName")}
        </h1>
        <p className="text-sm">{chrome.i18n.getMessage("panelDescription")}</p>
      </header>
      <AssetExplorer />
    </main>
  );
}
