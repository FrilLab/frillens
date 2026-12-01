import type {
  ModelDetails as Details,
  TextureMetadata,
} from "../../types/model";

const msg = (key: string, sub?: string) => chrome.i18n.getMessage(key, sub);

export function ModelDetails({ details }: { details: Details }) {
  const fields = [
    ["modelVersion", details.version],
    ["modelScenes", details.scenes],
    ["modelNodes", details.nodes],
    ["modelMeshes", details.meshes],
    ["modelMaterials", details.materials],
    ["modelTextures", details.textures],
    ["modelImages", details.images],
    ["modelAnimations", details.animations],
    ["modelBufferViews", details.bufferViews],
    ["modelAccessors", details.accessors],
  ] as const;

  return (
    <div className="space-y-3">
      {details.generator && (
        <p className="break-all text-xs text-muted">
          {msg("modelGenerator")}: {details.generator}
        </p>
      )}
      <dl className="grid grid-cols-2 gap-1 text-xs">
        {fields.map(([label, value]) => (
          <div
            key={label}
            className="flex justify-between gap-2 border-b border-border py-1"
          >
            <dt className="text-muted">{msg(label)}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {details.accessorTypes.length > 0 && (
        <p className="text-xs text-muted">
          {msg("modelAccessorTypes")}: {details.accessorTypes.join(", ")}
        </p>
      )}
      {details.buffers.length > 0 && (
        <div className="space-y-1">
          <h4 className="text-xs font-medium">{msg("modelBuffers")}</h4>
          <ul className="space-y-1 text-xs">
            {details.buffers.map((buf) => (
              <li key={buf.index} className="break-all">
                {buf.index + 1}. {msg(`texture_${buf.kind}`)} · {buf.byteLength}{" "}
                B{buf.name && ` · ${buf.name}`}
              </li>
            ))}
          </ul>
        </div>
      )}
      {details.extensionsUsed.length > 0 && (
        <div className="space-y-1">
          <h4 className="text-xs font-medium">{msg("modelExtensions")}</h4>
          <p className="break-all text-xs text-muted">
            {details.extensionsUsed.join(", ")}
            {details.extensionsRequired.length > 0
              ? ` (${msg("modelRequired")}: ${details.extensionsRequired.join(", ")})`
              : ""}
          </p>
        </div>
      )}
      <h4 className="text-xs font-medium">{msg("textureReferences")}</h4>
      {details.references.length === 0 ? (
        <p className="text-xs text-muted">{msg("noTextureReferences")}</p>
      ) : (
        <ul className="space-y-1 text-xs">
          {details.references.map((item) => (
            <li key={item.index} className="break-all">
              {item.index + 1}. {msg(`texture_${item.kind}`)}
              {item.name && ` · ${item.name}`}
              {item.matchedAsset && ` · ${item.matchedAsset}`}
            </li>
          ))}
        </ul>
      )}
      {details.notes.length > 0 && (
        <ul className="space-y-0.5 text-xs text-muted">
          {details.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
      <p className="text-xs text-muted">{msg("modelNotice")}</p>
    </div>
  );
}

export function TextureDetails({ texture }: { texture: TextureMetadata }) {
  const fields = [
    ["textureFormat", texture.format.toUpperCase()],
    ["textureDimensions", `${texture.width} × ${texture.height}`],
    ["textureDepth", texture.depth],
    ["textureLevels", texture.levels],
    ["textureLayers", texture.layers],
    ["textureFaces", texture.faces],
  ] as const;

  return (
    <div className="space-y-2">
      <dl className="grid grid-cols-2 gap-1 text-xs">
        {fields.map(([label, value]) => (
          <div
            key={label}
            className="flex justify-between gap-2 border-b border-border py-1"
          >
            <dt className="text-muted">{msg(label)}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <p className="break-all text-xs text-muted">
        {msg("textureEncoding")}: {texture.encoding}
      </p>
      <p className="text-xs text-muted">{msg("textureNotice")}</p>
    </div>
  );
}
