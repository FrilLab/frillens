import type { ModelFormat } from "../../types/asset";
import type { ModelDependency, ModelDetails } from "../../types/model";
import { sniffImageFormat } from "./content";
import { inspectModel } from "./model";
import { sanitizeLeafFilename } from "./resource";
import { sniffTextureFormat } from "./texture";
import {
  createStructuredZip,
  MAX_PACKAGE_BYTES,
  MAX_PACKAGE_FILES,
  validateSafeZipRelativePath,
} from "./zip";

export interface BuiltModelPackage {
  blob: Blob;
  filename: string;
  derivedManifest: boolean;
  fileCount: number;
}

function asOwnedArrayBuffer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy;
}

export async function buildModelPackageZip(options: {
  modelBytes: Uint8Array;
  format: ModelFormat;
  modelFilename: string;
  details?: ModelDetails;
  loadDependency: (dep: ModelDependency) => Promise<Uint8Array | null>;
}): Promise<BuiltModelPackage> {
  const details =
    options.details ?? inspectModel(options.modelBytes, options.format);
  if (!details.packageReady || details.validationCoverage !== "structural") {
    throw new Error("incomplete_dependencies");
  }

  const safeRootName = validateSafeZipRelativePath(
    sanitizeLeafFilename(options.modelFilename, `model.${options.format}`),
  );
  if (!safeRootName) {
    throw new Error("unsafe package path");
  }
  const expectedExt = `.${options.format}`;
  const rootFilename = safeRootName.toLowerCase().endsWith(expectedExt)
    ? safeRootName
    : `${safeRootName}${expectedExt}`;

  const usedPaths = new Set<string>([rootFilename.toLowerCase()]);
  const externalDeps = details.dependencies.filter(
    (dep) => dep.sourceKind === "external",
  );
  if (externalDeps.length + 1 > MAX_PACKAGE_FILES) {
    throw new Error("file limit");
  }

  let totalBytes = options.modelBytes.length;
  const dependencyEntries: Array<{
    name: string;
    bytes: Uint8Array<ArrayBuffer>;
  }> = [];

  const pathRewrites = new Map<string, string>();
  for (const dep of externalDeps) {
    if (
      !dep.safeRelativePath ||
      (dep.status !== "validated" && dep.status !== "present")
    ) {
      throw new Error("incomplete_dependencies");
    }
    const lower = dep.safeRelativePath.toLowerCase();
    if (usedPaths.has(lower)) {
      throw new Error("duplicate package path");
    }
    usedPaths.add(lower);
    const depBytes = await options.loadDependency(dep);
    if (!depBytes || depBytes.length === 0) {
      throw new Error("incomplete_dependencies");
    }
    if (
      dep.role === "buffer" &&
      dep.byteLength !== null &&
      depBytes.length < dep.byteLength
    ) {
      throw new Error("truncated_dependency");
    }
    if (
      dep.role === "image" &&
      !sniffImageFormat(depBytes) &&
      !sniffTextureFormat(depBytes)
    ) {
      throw new Error("invalid_dependency_signature");
    }
    totalBytes += depBytes.length;
    if (totalBytes > MAX_PACKAGE_BYTES) {
      throw new Error("byte limit");
    }
    dependencyEntries.push({
      name: dep.safeRelativePath,
      bytes: asOwnedArrayBuffer(depBytes),
    });
    pathRewrites.set(`${dep.role}:${dep.index}`, dep.safeRelativePath);
  }

  let rootBytes = asOwnedArrayBuffer(options.modelBytes);
  let derivedManifest = false;

  if (options.format === "gltf" && externalDeps.length > 0) {
    const rawJson = JSON.parse(
      new TextDecoder().decode(options.modelBytes),
    ) as {
      buffers?: Array<{ uri?: string }>;
      images?: Array<{ uri?: string }>;
    };
    let needsRewrite = false;
    if (Array.isArray(rawJson.buffers)) {
      for (let i = 0; i < rawJson.buffers.length; i++) {
        const buf = rawJson.buffers[i];
        const rewritten = pathRewrites.get(`buffer:${i}`);
        if (
          buf &&
          typeof buf.uri === "string" &&
          rewritten &&
          buf.uri !== rewritten
        ) {
          buf.uri = rewritten;
          needsRewrite = true;
        }
      }
    }
    if (Array.isArray(rawJson.images)) {
      for (let i = 0; i < rawJson.images.length; i++) {
        const img = rawJson.images[i];
        const rewritten = pathRewrites.get(`image:${i}`);
        if (
          img &&
          typeof img.uri === "string" &&
          rewritten &&
          img.uri !== rewritten
        ) {
          img.uri = rewritten;
          needsRewrite = true;
        }
      }
    }
    if (needsRewrite) {
      derivedManifest = true;
      rootBytes = asOwnedArrayBuffer(
        new TextEncoder().encode(JSON.stringify(rawJson, null, 2)),
      );
    }
  }

  const zipEntries = [
    { name: rootFilename, bytes: rootBytes },
    ...dependencyEntries,
  ];
  const blob = createStructuredZip(zipEntries);
  const stem = rootFilename.replace(/\.(?:glb|gltf)$/i, "");
  return {
    blob,
    filename: `${stem}-package.zip`,
    derivedManifest,
    fileCount: zipEntries.length,
  };
}
