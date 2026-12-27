import type { Asset } from "../../types/asset";
import type { ModelDetails } from "../../types/model";
import type { SessionResourceBudget } from "../runtime/budget";
import type { QuickDocumentScope } from "../runtime/quick-operation";
import type { createReadAdmission } from "../runtime/read-admission";
import type { OperationHandle } from "../runtime/session";
import type { AdvancedPreview } from "./advanced-inspection";
import { assetTrust } from "./asset-trust";
import { BINARY_CHUNK_BYTES } from "./binary-source";
import type { ModelProgress } from "./model-progress";
import { MAX_SESSION_MS } from "./resource";

export interface GlbInspection {
  sourceBytes: number;
  details: ModelDetails;
  revision: Asset["revision"];
}

interface GlbPreviewContext {
  begin: () => OperationHandle;
  documentScope: () => QuickDocumentScope | null;
  assertCurrentDocument: (
    document: QuickDocumentScope,
    signal: AbortSignal,
  ) => Promise<void>;
  assets: Map<number, Asset>;
  sources: ReadonlyMap<number, string>;
  inspections: Map<number, GlbInspection>;
  admission: ReturnType<typeof createReadAdmission>;
  budget: SessionResourceBudget;
  emit: () => void;
  /** Automatic streams may start again. */
  resume: () => void;
}

/** A model the user opens takes the document stream from automatic
 * verification, which continues once the transfer ends.
 */
export function createGlbPreviewReader(context: GlbPreviewContext) {
  const { assets, sources, inspections } = context;
  let selected = 0;
  let automatic = new AbortController();

  function hold() {
    selected++;
    automatic.abort();
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      if (--selected) return;
      automatic = new AbortController();
      context.resume();
    };
  }

  async function read(
    asset: Asset,
    userSignal: AbortSignal,
    progress: (value: ModelProgress) => void,
  ): Promise<AdvancedPreview> {
    const document = context.documentScope();
    const url = sources.get(asset.id);
    const current = assets.get(asset.id);
    if (
      !document ||
      !url ||
      asset.format !== "glb" ||
      !current ||
      assetTrust(current) === "unsafe"
    )
      throw new Error("unavailable");
    const op = context.begin();
    const lifetime = AbortSignal.any([op.signal, userSignal]);
    // Stalled transfers stop on their own; this only bounds the whole job.
    const signal = AbortSignal.any([
      lifetime,
      AbortSignal.timeout(MAX_SESSION_MS),
    ]);
    const resume = hold();
    progress({ stage: "waiting", completed: 0, total: 0 });
    const key = `glb-detail:${asset.id}`;
    const reservation = await context.admission.reserve(
      key,
      16 * BINARY_CHUNK_BYTES,
      "manual",
      signal,
    );
    let retained = false;
    const release = () => {
      context.budget.evict(key);
      op.cancel();
    };
    try {
      if (!reservation) throw new Error("limit");
      await context.assertCurrentDocument(document, signal);
      const [{ inspectObservedGlbStream }, { applyGlbMetadata }] =
        await Promise.all([import("./glb-stream"), import("./glb-thumbnail")]);
      const result = await inspectObservedGlbStream(
        document,
        url,
        signal,
        "detail",
        progress,
      );
      await context.assertCurrentDocument(document, signal);
      const latest = assets.get(asset.id);
      if (
        !op.isCurrent() ||
        signal.aborted ||
        !latest ||
        latest.revision !== current.revision ||
        sources.get(asset.id) !== url ||
        assetTrust(latest) === "unsafe"
      )
        throw new Error("unavailable");
      assets.set(
        asset.id,
        applyGlbMetadata(
          latest,
          result.sourceBytes,
          result.details,
          true,
          latest.advancedMetadata?.kind === "model" &&
            latest.advancedMetadata.previewAdmitted === true,
        ),
      );
      inspections.set(asset.id, {
        sourceBytes: result.sourceBytes,
        details: result.details,
        revision: latest.revision,
      });
      context.emit();
      const { preview, previewDetail } = result;
      const usable =
        preview !== undefined && result.details.geometryPayload !== "invalid";
      if (usable) {
        // Keep the preview accounted for until the detail closes.
        reservation.release();
        if (
          !context.budget.commit(key, preview.size, "model", { pinned: true })
        )
          throw new Error("limit");
        lifetime.addEventListener("abort", release, { once: true });
        retained = true;
      }
      return {
        kind: "model",
        format: "glb",
        details: result.details,
        sourceBytes: result.sourceBytes,
        ...(usable ? { blob: preview } : { previewUnavailable: true }),
        ...(previewDetail === "geometry" ? { reduced: true } : {}),
        ...(previewDetail === "textures_reduced"
          ? { texturesReduced: true }
          : {}),
      };
    } finally {
      reservation?.release();
      resume();
      if (!retained) release();
    }
  }

  return {
    read,
    /** A selected model owns the document stream. */
    busy: () => selected > 0,
    automaticSignal: () => automatic.signal,
  };
}
