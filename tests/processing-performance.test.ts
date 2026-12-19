import { afterEach, describe, expect, it, vi } from "vitest";
import { semanticClassificationKey } from "../lib/assets/semantic-classify";
import { createVerificationScheduler } from "../lib/assets/verification-scheduler";
import { createNativePreviewGate } from "../lib/runtime/native-preview";
import { createProcessingMetrics } from "../lib/runtime/processing-metrics";
import { createOperationScope } from "../lib/runtime/session";
import type { Asset } from "../types/asset";

const asset: Asset = {
  id: 1,
  name: "image.png",
  format: "png",
  category: "image",
  size: null,
  sources: ["dom"],
};

describe("processing performance and isolation", () => {
  afterEach(() => vi.useRealTimers());

  it("aggregates stage times once and discards old samples on reset", () => {
    let now = 0;
    const metrics = createProcessingMetrics(true, () => now);
    const finish = metrics.start("worker", "font.inspect");
    now = 12;
    finish();
    finish("error");
    const second = metrics.start("worker", "font.inspect");
    now = 17;
    second("error");
    expect(metrics.snapshot()["worker:font.inspect"]).toMatchObject({
      count: 2,
      errors: 1,
      totalMs: 17,
      maxMs: 12,
    });
    const stale = metrics.start("queue");
    metrics.clear();
    stale();
    expect(metrics.snapshot()).toEqual({});
    const disabled = createProcessingMetrics(false, () => {
      throw new Error("Disabled metrics must not read the clock");
    });
    disabled.start("worker")();
    expect(disabled.snapshot()).toEqual({});
  });

  it("bounds timed-out native jobs and disposes their late resources", async () => {
    vi.useFakeTimers();
    const gate = createNativePreviewGate(1, "test");
    const signal = new AbortController().signal;
    let complete = (_value: string) => {};
    const dispose = vi.fn();
    const first = expect(
      gate(
        () =>
          new Promise<string>((resolve) => {
            complete = resolve;
          }),
        signal,
        100,
        dispose,
      ),
    ).rejects.toMatchObject({ reason: "timeout" });
    await vi.advanceTimersByTimeAsync(100);
    await first;
    const next = vi.fn(async () => "next");
    await expect(gate(next, signal, 100)).rejects.toThrow(
      "native_preview_busy",
    );
    expect(next).not.toHaveBeenCalled();
    complete("late");
    await vi.advanceTimersByTimeAsync(0);
    expect(dispose).toHaveBeenCalledWith("late");
    await expect(gate(next, signal, 100)).resolves.toBe("next");
  });

  it("lets the next thumbnail wait for a cancelled native decode without starting a second decode", async () => {
    const gate = createNativePreviewGate(1, "test", true);
    const first = new AbortController();
    const next = new AbortController();
    let complete = (_value: string) => {};
    const late = new Promise<string>((resolve) => {
      complete = resolve;
    });
    const dispose = vi.fn();
    const abandoned = gate(() => late, first.signal, 1000, dispose);
    await Promise.resolve();
    first.abort();
    await expect(abandoned).rejects.toMatchObject({ reason: "cancelled" });

    const render = vi.fn(async () => "thumbnail");
    const waiting = gate(render, next.signal, 1000);
    const queued = new AbortController();
    const cancelled = vi.fn(async () => "old filter");
    const discarded = gate(cancelled, queued.signal, 1000);
    queued.abort();
    await expect(discarded).rejects.toMatchObject({ reason: "cancelled" });
    expect(render).not.toHaveBeenCalled();

    complete("late resource");
    await expect(waiting).resolves.toBe("thumbnail");
    expect(dispose).toHaveBeenCalledWith("late resource");
    expect(render).toHaveBeenCalledTimes(1);
    expect(cancelled).not.toHaveBeenCalled();
  });

  it("keeps normal verification moving while heavy work is stalled", async () => {
    vi.useFakeTimers();
    const scope = createOperationScope();
    const op = scope.begin();
    const heavy = { ...asset, id: 2 };
    const font = { ...asset, id: 3, category: "font" as const };
    let release = () => {};
    const verify = vi.fn(async (lane: string) => {
      if (lane === "heavy")
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return undefined;
    });
    const scheduler = createVerificationScheduler(
      op,
      (lane, attempted) => {
        const candidate =
          lane === "heavy" ? heavy : lane === "font" ? font : asset;
        return attempted.has(candidate.id) ? undefined : candidate;
      },
      verify,
    );
    scheduler.wake();
    await vi.advanceTimersByTimeAsync(50);
    expect(verify.mock.calls.map(([lane]) => lane).sort()).toEqual([
      "font",
      "heavy",
      "raster",
    ]);
    scope.invalidate();
    release();
    await vi.advanceTimersByTimeAsync(1000);
    expect(verify).toHaveBeenCalledTimes(3);
  });

  it("retries only explicit retry outcomes once with a cooldown", async () => {
    vi.useFakeTimers();
    const scope = createOperationScope();
    const verify = vi.fn(async () => "retry" as const);
    const exhausted = vi.fn();
    const scheduler = createVerificationScheduler(
      scope.begin(),
      (lane, attempted) =>
        lane === "font" && !attempted.has(asset.id) ? asset : undefined,
      verify,
      exhausted,
    );
    scheduler.wake();
    await vi.advanceTimersByTimeAsync(400);
    expect(verify).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(200);
    expect(verify).toHaveBeenCalledTimes(2);
    expect(exhausted).toHaveBeenCalledWith(asset);
    await vi.advanceTimersByTimeAsync(1000);
    expect(verify).toHaveBeenCalledTimes(2);
    scope.dispose();
  });

  it("does not admit a concurrent duplicate requeue and deduplicates requested IDs", async () => {
    vi.useFakeTimers();
    const scope = createOperationScope();
    let release = () => {};
    const verify = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return undefined;
    });
    const scheduler = createVerificationScheduler(
      scope.begin(),
      (lane, attempted) =>
        lane === "font" && !attempted.has(asset.id) ? asset : undefined,
      verify,
    );

    scheduler.wake();
    await vi.advanceTimersByTimeAsync(50);
    expect(scheduler.isActive(asset.id)).toBe(true);
    expect(scheduler.requeue([asset.id, asset.id])).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(verify).toHaveBeenCalledOnce();

    release();
    await vi.advanceTimersByTimeAsync(50);
    expect(scheduler.isActive(asset.id)).toBe(false);
    expect(scheduler.requeue([asset.id, asset.id])).toEqual([asset.id]);
    scope.dispose();
  });

  it("keeps semantic inputs stable across status-only updates", () => {
    const original = semanticClassificationKey({ asset });
    expect(
      semanticClassificationKey({ asset: { ...asset, status: "loading" } }),
    ).toBe(original);
    expect(
      semanticClassificationKey({ asset: { ...asset, name: "normal.png" } }),
    ).not.toBe(original);
  });
});
