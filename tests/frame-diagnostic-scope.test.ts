import { describe, expect, it } from "vitest";
import {
  createFrameDiagnosticScope,
  type FrameDiagnosticIdentity,
} from "../lib/runtime/frame-diagnostic-scope";

const first: FrameDiagnosticIdentity = {
  tabId: 7,
  windowId: 1,
  frameId: 2,
  documentId: "fixture-document",
  origin: "https://fixture.test",
  generation: "a".repeat(32),
};

describe("embedded frame diagnostic identity", () => {
  it("does not merge distinct frame documents", () => {
    const scope = createFrameDiagnosticScope(7, 1);
    const second = { ...first, frameId: 3, documentId: "second" };
    const signal = scope.register(first);
    expect(signal).not.toBeNull();
    expect(scope.register({ ...first })).toBe(signal);
    expect(scope.register(second)).not.toBe(signal);
    expect(scope.isCurrent(first)).toBe(true);
    expect(scope.isCurrent(second)).toBe(true);
    scope.remove(first.frameId);
    expect(signal?.aborted).toBe(true);
    expect(scope.isCurrent(second)).toBe(true);
  });

  it("invalidates old work when document identity or generation changes", () => {
    const scope = createFrameDiagnosticScope(7, 1);
    const signal = scope.register(first);
    const replacement = {
      ...first,
      documentId: "replacement",
      generation: "b".repeat(32),
    };
    expect(scope.register(replacement)).not.toBe(signal);
    expect(signal?.aborted).toBe(true);
    expect(scope.isCurrent(first)).toBe(false);
    expect(scope.isCurrent(replacement)).toBe(true);
    scope.dispose();
    expect(scope.isCurrent(replacement)).toBe(false);
    expect(scope.register(first)).toBeNull();
  });

  it("rejects mismatched view IDs and noncanonical or sensitive origins", () => {
    const scope = createFrameDiagnosticScope(7, 1);
    for (const identity of [
      { ...first, tabId: 8 },
      { ...first, windowId: 2 },
      { ...first, frameId: 0 },
      { ...first, documentId: "" },
      { ...first, generation: "" },
      { ...first, origin: "https://fixture.test/path?secret=1" },
      { ...first, origin: "https://user:password@fixture.test" },
      { ...first, origin: "null" },
      { ...first, origin: "file:///fixture" },
    ]) {
      expect(scope.register(identity)).toBeNull();
    }
  });

  it("bounds retained frames and aborts all work on disposal", () => {
    const scope = createFrameDiagnosticScope(7, 1);
    const signals = Array.from({ length: 8 }, (_, index) =>
      scope.register({
        ...first,
        frameId: index + 1,
        documentId: `fixture-${index}`,
      }),
    );
    expect(signals.every((signal) => signal !== null)).toBe(true);
    expect(scope.register({ ...first, frameId: 9 })).toBeNull();
    scope.dispose();
    expect(signals.every((signal) => signal?.aborted)).toBe(true);
  });
});
