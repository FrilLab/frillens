import { describe, expect, it, vi } from "vitest";
import { createVerificationProgressStore } from "../lib/assets/verification-progress";

describe("verification progress", () => {
  it("publishes only actual milestone changes for the active asset", () => {
    const store = createVerificationProgressStore();
    const listener = vi.fn();
    const other = vi.fn();
    const unsubscribe = store.subscribe(1, listener);
    store.subscribe(2, other);
    const job = store.begin(1);
    expect(store.get(1)).toBe(0);
    job.acquired();
    job.acquired();
    expect(store.get(1)).toBe(50);
    job.finish();
    job.finish();
    expect(store.get(1)).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(3);
    expect(other).not.toHaveBeenCalled();
    unsubscribe();
    store.begin(1).finish();
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("keeps overlapping work active without regressing progress", () => {
    const store = createVerificationProgressStore();
    const first = store.begin(1);
    first.acquired();
    const second = store.begin(1);
    first.finish();
    expect(store.get(1)).toBe(50);
    second.finish();
    expect(store.get(1)).toBeUndefined();
  });

  it("ignores stale operations after clearing or reusing an asset ID", () => {
    const store = createVerificationProgressStore();
    const previous = store.begin(1);
    previous.acquired();
    store.clear();
    const current = store.begin(1);
    previous.acquired();
    previous.finish();
    expect(store.get(1)).toBe(0);
    current.finish();
    expect(store.get(1)).toBeUndefined();
  });
});
