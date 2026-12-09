import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionResourceBudget } from "../lib/runtime/budget";
import { createReadAdmission } from "../lib/runtime/read-admission";
import { nextTaskIndex } from "../lib/runtime/task-priority";

describe("shared priority admission", () => {
  afterEach(() => vi.useRealTimers());

  it("gives a waiting user request priority without preempting active reads", async () => {
    vi.useFakeTimers();
    const budget = new SessionResourceBudget({ maxConcurrentReads: 1 });
    const admission = createReadAdmission(budget);
    const signal = new AbortController().signal;
    const active = await admission.reserve("active", 1, "automatic", signal);
    const background = admission.reserve("background", 1, "automatic", signal);
    const manual = admission.reserve("manual", 1, "manual", signal);
    active?.release();
    await vi.advanceTimersByTimeAsync(25);
    const first = await manual;
    expect(first?.key).toBe("manual");
    first?.release();
    await vi.advanceTimersByTimeAsync(25);
    const second = await background;
    expect(second?.key).toBe("background");
    second?.release();
    expect(budget.snapshot().inFlightReads).toBe(0);
  });

  it("does not starve old background requests", () => {
    expect(
      nextTaskIndex(
        [
          { priority: "automatic", queuedAt: 0 },
          { priority: "manual", queuedAt: 5000 },
        ],
        5000,
      ),
    ).toBe(0);
  });

  it("removes cancelled and obsolete requests without reading", async () => {
    vi.useFakeTimers();
    const budget = new SessionResourceBudget({ maxConcurrentReads: 1 });
    const admission = createReadAdmission(budget);
    const controller = new AbortController();
    const active = budget.reserveRead("active", 1);
    const pending = admission.reserve(
      "cancelled",
      1,
      "manual",
      controller.signal,
    );
    controller.abort();
    await expect(pending).resolves.toBeNull();
    let cached = false;
    const obsolete = admission.reserve(
      "cached",
      1,
      "automatic",
      new AbortController().signal,
      () => cached,
    );
    cached = true;
    active?.release();
    await vi.advanceTimersByTimeAsync(25);
    await expect(obsolete).resolves.toBeNull();
    expect(budget.snapshot().inFlightReads).toBe(0);
  });
});
