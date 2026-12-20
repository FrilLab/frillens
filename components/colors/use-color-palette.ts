import { useEffect, useState } from "react";
import {
  type ColorSessionState,
  createColorSession,
  IDLE_COLOR_STATE,
} from "../../lib/colors/color-session";
import type { QuickDocumentScope } from "../../lib/runtime/quick-operation";

/** Colors are collected while detection is ON, whichever category is open. */
export function useColorPalette(
  document: QuickDocumentScope | null | undefined,
  enabled: boolean,
): ColorSessionState {
  const [state, setState] = useState(IDLE_COLOR_STATE);
  useEffect(() => {
    if (!enabled || !document) return;
    const session = createColorSession(setState);
    session.start(document);
    return () => {
      session.dispose();
      setState(IDLE_COLOR_STATE);
    };
  }, [document, enabled]);
  // Never render a previous document's palette before the effect cleans up.
  return enabled && document ? state : IDLE_COLOR_STATE;
}
