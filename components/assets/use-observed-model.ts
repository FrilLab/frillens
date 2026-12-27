import { type RefObject, useCallback, useRef, useState } from "react";
import type { AdvancedPreview } from "../../lib/assets/advanced-inspection";
import { displayAssetSize } from "../../lib/assets/metadata";
import {
  createModelProgressStore,
  type ModelProgress,
} from "../../lib/assets/model-progress";
import type { PopupSession } from "../../lib/assets/popup-state";
import type { OperationClient } from "../../lib/runtime/operation-client";
import type { Asset } from "../../types/asset";
import type { QuickSurface } from "../../types/operation";

/** Acquire, verify and prepare the selected website model in one pass. */
export function useObservedModel(options: {
  session: RefObject<PopupSession | null>;
  tabId: RefObject<number | null>;
  surface: QuickSurface;
  operationClient: OperationClient;
}) {
  const latest = useRef(options);
  latest.current = options;
  const [progress] = useState(createModelProgressStore);
  const [loading, setLoading] = useState(false);
  const active = useRef<AbortController | null>(null);

  const cancel = useCallback(() => active.current?.abort(), []);

  const load = useCallback(
    async (
      asset: Asset,
      parent: AbortSignal,
    ): Promise<AdvancedPreview | null> => {
      const { session, tabId, surface, operationClient } = latest.current;
      const instance = session.current;
      if (!instance) return null;
      active.current?.abort();
      const controller = new AbortController();
      active.current = controller;
      const signal = AbortSignal.any([parent, controller.signal]);
      const current = () => active.current === controller && !signal.aborted;
      setLoading(true);
      const total = displayAssetSize(asset) ?? undefined;
      const op = operationClient.start({
        name: asset.name,
        kind: "asset-inspection",
        stage: "acquiring",
        tabId: tabId.current ?? undefined,
        surface,
        ...(total ? { totalBytes: total } : {}),
        cancellable: true,
        signal,
        onCancel: () => controller.abort(),
      });
      const update = (value: ModelProgress) => {
        if (!current()) return;
        progress.set(value);
        if (value.stage === "download")
          operationClient.update(op.id, {
            stage: "downloading",
            completedBytes: value.completed,
          });
      };
      try {
        const value = await instance.readObservedGlbPreview(
          asset,
          signal,
          update,
        );
        if (!current()) return null;
        operationClient.complete(op.id);
        return value;
      } catch (error) {
        // Cancelling is a choice, not a failure.
        if (signal.aborted) return null;
        operationClient.fail(op.id, "modelViewerUnavailable", false);
        throw error;
      } finally {
        if (active.current === controller) {
          active.current = null;
          progress.set(null);
          setLoading(false);
        }
      }
    },
    [progress],
  );

  return { progress, loading, load, cancel };
}
