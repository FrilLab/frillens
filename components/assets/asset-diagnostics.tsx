import type { Asset } from "../../types/asset";

export function AssetDiagnostics({
  asset,
  preview,
  download,
}: {
  asset: Asset;
  preview: string;
  download?: string;
}) {
  const { acquisition, diagnostic, status } = asset;
  if (!acquisition?.length && !diagnostic) return null;
  return (
    <details className="text-xs text-muted">
      <summary>Asset diagnostics</summary>
      <pre className="overflow-auto">
        {JSON.stringify(
          { acquisition, diagnostic, status, preview, download },
          null,
          2,
        )}
      </pre>
    </details>
  );
}
