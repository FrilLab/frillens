import { Download } from "lucide-react";
import { formatAssetBytes } from "../../lib/assets/metadata";
import type {
  ModelDetails as Details,
  TextureMetadata,
} from "../../types/model";
import { Button } from "../ui/button";

const msg = (key: string, sub?: string) => chrome.i18n.getMessage(key, sub);

export function ModelDetails({
  details,
  onDownloadPackage,
  onDownloadEmbeddedTexture,
  onPreviewEmbeddedTexture,
  hasPreview = false,
}: {
  details: Details;
  hasPreview?: boolean;
  onDownloadPackage?: () => void;
  onDownloadEmbeddedTexture?: (imageIndex: number) => void;
  onPreviewEmbeddedTexture?: (imageIndex: number) => void;
}) {
  const fields = [
    ["modelVersion", details.version],
    ["modelScenes", details.scenes],
    ["modelNodes", details.nodes],
    ["modelMeshes", details.meshes],
    ["modelPrimitives", details.geometry.primitives],
    ["modelVertexEntries", details.geometry.vertices ?? "—"],
    ["modelDeclaredTriangles", details.geometry.triangles ?? "—"],
    ["modelSkins", details.skins],
    ["modelJoints", details.joints],
    ["modelBufferBytes", formatAssetBytes(details.declaredBufferBytes)],
    ["modelBuffers", details.bufferCount],
    ["modelMaterials", details.materials],
    ["modelTextures", details.textures],
    ["modelImages", details.images],
    ["modelAnimations", details.animations],
    ["modelBufferViews", details.bufferViews],
    ["modelAccessors", details.accessors],
  ] as const;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="text-muted">
          {msg("modelValidationLabel")}:{" "}
          <strong className="font-medium text-foreground">
            {msg(`modelValidation_${details.validationCoverage}`)}
          </strong>
        </span>
        {onDownloadPackage && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!details.packageReady}
            title={
              details.packageReady
                ? msg("modelDownloadPackage")
                : msg("modelPackageIncomplete")
            }
            onClick={onDownloadPackage}
          >
            <Download size={14} aria-hidden="true" />
            {msg("modelDownloadPackage")}
          </Button>
        )}
      </div>
      {!details.packageReady &&
        details.validationCoverage !== "structural" &&
        details.dependencies.length > 0 && (
          <p className="text-xs text-muted">{msg("modelPackageIncomplete")}</p>
        )}
      {details.geometryPayload && (
        <p className="text-xs text-muted">
          {msg("modelGeometryPayload")}:{" "}
          <strong className="font-medium text-foreground">
            {msg(`modelGeometryPayload_${details.geometryPayload}`)}
          </strong>
        </p>
      )}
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
            <dt className="text-muted">{msg(label ?? "")}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {details.geometry.modes.length > 0 && (
        <p className="text-xs text-muted">
          {msg("modelPrimitiveModes")} ·{" "}
          {details.geometry.modes
            .map((mode) => msg(`modelPrimitiveMode${mode}`))
            .join(", ")}
        </p>
      )}
      {details.geometry.indexTypes.length > 0 && (
        <p className="text-xs text-muted">
          {msg("modelIndexTypes")} · {details.geometry.indexTypes.join(", ")}
        </p>
      )}
      {details.geometry.bounds && (
        <p className="text-xs text-muted">
          {msg("modelLocalBounds")} · [{details.geometry.bounds.min.join(", ")}]
          → [{details.geometry.bounds.max.join(", ")}]
        </p>
      )}
      {details.geometry.sparse && (
        <p className="text-xs text-muted">{msg("modelSparseAccessors")}</p>
      )}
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
      {details.dependencies.length > 0 && (
        <div className="space-y-1">
          <h4 className="text-xs font-medium">{msg("modelDependencies")}</h4>
          <ul className="space-y-1 text-xs">
            {details.dependencies.map((dep) => (
              <li key={dep.id} className="break-all text-muted">
                {dep.role} #{dep.index + 1} · {msg(`dep_${dep.status}`)}
                {dep.uri && ` · ${dep.uri}`}
                {dep.matchedAsset && ` → ${dep.matchedAsset}`}
              </li>
            ))}
          </ul>
        </div>
      )}
      {details.embeddedTextures.length > 0 && (
        <div className="space-y-1">
          <h4 className="text-xs font-medium">
            {msg("modelEmbeddedTextures")}
          </h4>
          <ul className="space-y-1 text-xs">
            {details.embeddedTextures.map((tex) => (
              <li
                key={tex.index}
                className="flex flex-wrap items-center justify-between gap-2"
              >
                <span className="break-all text-muted">
                  {tex.name} · {tex.mimeType}
                  {tex.width && tex.height
                    ? ` · ${tex.width}×${tex.height}`
                    : ""}
                </span>
                {onPreviewEmbeddedTexture && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => onPreviewEmbeddedTexture(tex.index)}
                  >
                    {msg("textureViewerTitle")}
                  </Button>
                )}
                {onDownloadEmbeddedTexture && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => onDownloadEmbeddedTexture(tex.index)}
                  >
                    <Download size={12} aria-hidden="true" />
                    {msg("downloadAsset")}
                  </Button>
                )}
              </li>
            ))}
          </ul>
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
      {!hasPreview && (
        <p className="text-xs text-muted">{msg("modelNotice")}</p>
      )}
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
    ...(texture.colorSpace
      ? [
          [
            "imageColorSpace",
            texture.colorSpace === "srgb" ? "sRGB" : msg("colorLinear"),
          ],
        ]
      : []),
    ...(texture.decodedBytes
      ? [["textureDecodedRgb32f", formatAssetBytes(texture.decodedBytes)]]
      : []),
    ...(texture.gpuBytes
      ? [["textureGpuEstimate", formatAssetBytes(texture.gpuBytes)]]
      : []),
  ] as const;

  return (
    <div className="space-y-2">
      <p className="text-xs text-muted">
        {msg("modelValidationLabel")}:{" "}
        <strong className="font-medium text-foreground">
          {msg(`textureValidation_${texture.validationStatus}`)}
        </strong>
        {texture.orientation ? ` · ${texture.orientation}` : ""}
      </p>
      <dl className="grid grid-cols-2 gap-1 text-xs">
        {fields.map(([label, value]) => (
          <div
            key={label}
            className="flex justify-between gap-2 border-b border-border py-1"
          >
            <dt className="text-muted">{msg(label ?? "")}</dt>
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
