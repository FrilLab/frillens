export function AssetExplorer() {
  return (
    <section className="space-y-2 rounded-lg border border-current/15 p-4">
      <h2 className="text-base font-medium">
        {chrome.i18n.getMessage("assetExplorerTitle")}
      </h2>
      <p className="text-sm opacity-70">
        {chrome.i18n.getMessage("assetExplorerStatus")}
      </p>
    </section>
  );
}
