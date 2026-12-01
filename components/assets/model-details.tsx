import type { ModelDetails as Details } from "../../types/model";

export function ModelDetails({ details }: { details: Details }) {
  const fields = [
    ["modelScenes", details.scenes],
    ["modelNodes", details.nodes],
    ["modelMeshes", details.meshes],
    ["modelMaterials", details.materials],
    ["modelTextures", details.textures],
    ["modelImages", details.images],
    ["modelAnimations", details.animations],
  ] as const;
  return (
    <div className="space-y-3">
      <dl className="grid grid-cols-2 gap-1 text-xs">
        {fields.map(([label, value]) => (
          <div
            key={label}
            className="flex justify-between gap-2 border-b border-border py-1"
          >
            <dt className="text-muted">{chrome.i18n.getMessage(label)}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <h4 className="text-xs font-medium">
        {chrome.i18n.getMessage("textureReferences")}
      </h4>
      <ul className="space-y-1 text-xs">
        {details.references.map((item) => (
          <li key={item.index} className="break-all">
            {item.index + 1}. {chrome.i18n.getMessage(`texture_${item.kind}`)}
            {item.name && ` · ${item.name}`}
            {item.matchedAsset && ` · ${item.matchedAsset}`}
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted">
        {chrome.i18n.getMessage("modelNotice")}
      </p>
    </div>
  );
}
