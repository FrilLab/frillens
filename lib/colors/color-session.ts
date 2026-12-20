import type {
  ColorObservation,
  ColorPalette,
  ColorSnapshot,
  ColorVariable,
  ColorVariableUse,
} from "../../types/color";
import type { QuickDocumentScope } from "../runtime/quick-operation";
import { createOperationScope, withOperationTimeout } from "../runtime/session";
import { colorCollector } from "./color-collector";
import { MAX_COLOR_VALUE_CHARS } from "./color-value";
import {
  buildPalette,
  COLOR_PROPERTIES,
  createColorExtractor,
  EMPTY_PALETTE,
} from "./palette";

const SCAN_POLL_MS = 500;
const IDLE_POLL_MS = 2000;
const MAX_OBSERVATIONS = 4096;
const MAX_VARIABLES = 512;

export interface ColorSessionState {
  palette: ColorPalette;
  scanning: boolean;
}

export const IDLE_COLOR_STATE: ColorSessionState = {
  palette: EMPTY_PALETTE,
  scanning: false,
};

const isText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;
const isVariableName = (value: unknown): value is string =>
  typeof value === "string" && /^--[\w-]{1,126}$/.test(value);

function records(value: unknown, max: number): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value
        .slice(0, max)
        .filter((item) => typeof item === "object" && item !== null)
    : [];
}

/** Page-world data is untrusted even though the collector is bundled. */
export function parseColorSnapshot(
  value: Record<string, unknown>,
): ColorSnapshot {
  return {
    limited: value.limited === true,
    observations: records(
      value.observations,
      MAX_OBSERVATIONS,
    ).flatMap<ColorObservation>(({ property, value: text, count }) =>
      typeof property === "string" &&
      COLOR_PROPERTIES.has(property) &&
      isText(text, MAX_COLOR_VALUE_CHARS) &&
      Number.isSafeInteger(count) &&
      (count as number) > 0 &&
      (count as number) <= 1_000_000
        ? [{ property, value: text, count: count as number }]
        : [],
    ),
    variables: records(value.variables, MAX_VARIABLES).flatMap<ColorVariable>(
      ({ name, value: text }) =>
        isVariableName(name) && isText(text, 128)
          ? [{ name, value: text }]
          : [],
    ),
    uses: records(value.uses, MAX_VARIABLES).flatMap<ColorVariableUse>(
      ({ name, value: text, property, computed }) =>
        isVariableName(name) &&
        isText(text, 128) &&
        typeof property === "string" &&
        isText(computed, MAX_COLOR_VALUE_CHARS)
          ? [{ name, value: text, property, computed }]
          : [],
    ),
  };
}

/**
 * Read the shared in-page collector for one authorized document. Popup and
 * Side Panel poll the same collector, independently of binary asset work.
 */
export function createColorSession(
  onChange: (state: ColorSessionState) => void,
) {
  const scope = createOperationScope();
  const extractor = createColorExtractor();
  let state = IDLE_COLOR_STATE;

  function emit(next: ColorSessionState) {
    if (next.palette === state.palette && next.scanning === state.scanning)
      return;
    state = next;
    onChange(next);
  }

  function clear() {
    scope.invalidate();
    extractor.clear();
    emit(IDLE_COLOR_STATE);
  }

  function start(document: QuickDocumentScope) {
    clear();
    const op = scope.begin();
    let known: { collector: string; revision: number } | undefined;

    async function poll() {
      let delay = IDLE_POLL_MS;
      try {
        const [reply] = await withOperationTimeout(
          chrome.scripting.executeScript({
            target: {
              tabId: document.tabId,
              documentIds: [document.documentId],
            },
            world: "ISOLATED",
            func: colorCollector,
            args: known
              ? [document.origin, document.generation, known]
              : [document.origin, document.generation],
          }),
          5000,
          op.signal,
        );
        if (!op.isCurrent()) return;
        const result = reply?.result;
        if (
          !result ||
          result.origin !== document.origin ||
          result.generation !== document.generation ||
          result.href !== document.href
        ) {
          // OFF, expiry or navigation. A new inspection starts a new session.
          clear();
          return;
        }
        const scanning = result.scanning === true;
        if (scanning) delay = SCAN_POLL_MS;
        if (result.observations) {
          known = { collector: result.collector, revision: result.revision };
          emit({
            palette: buildPalette(
              parseColorSnapshot(result),
              extractor.extract,
            ),
            scanning,
          });
        } else emit({ palette: state.palette, scanning });
      } catch {
        // The document may be navigating; document scope changes end polling.
      }
      if (op.isCurrent()) op.setTimeout(() => void poll(), delay);
    }
    void poll();
  }

  return {
    start,
    clear,
    dispose() {
      clear();
      scope.dispose();
    },
  };
}
