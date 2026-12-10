import type { PopupInspectionState } from "../../lib/assets/popup-state";

export function detectionHelpText(
  state: PopupInspectionState,
  enabled: boolean,
  message: (key: string, substitution?: string) => string,
): string {
  const help = [
    message("popupQuickCoverage"),
    message("assetCoverageHint"),
    message("exportNotice"),
  ];
  if (enabled) {
    help.push(message("detectionScopePausedHint"));
    if (state.supported && state.scanned && !state.error) {
      if ((state.skippedCrossOriginFrames ?? 0) > 0) {
        help.push(
          message(
            "embeddedFramesNotInspected",
            String(state.skippedCrossOriginFrames),
          ),
        );
      }
      if (state.discoveryScanning) {
        help.push(message("discoveryScanning", String(state.assets.length)));
      }
      if (state.scanTruncated) help.push(message("discoveryPartialScan"));
      if (state.discoveryLimitReached) help.push(message("discoveryLimitHelp"));
    }
  }
  return help.join("\n\n");
}
