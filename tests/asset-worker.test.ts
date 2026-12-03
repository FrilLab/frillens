import { afterEach, describe, expect, it, vi } from "vitest";
import { AssetWorker } from "../lib/workers/client";
import type { Request } from "../lib/workers/protocol";

function setup() {
  const fake = {
    onmessage: (_event: MessageEvent<unknown>) => {},
    onerror: () => {},
    postMessage: vi.fn<(request: Request) => void>(),
    terminate: vi.fn(),
  };
  const create = vi.fn(() => fake as unknown as Worker);
  const worker = new AssetWorker(create);
  return { fake, create, worker };
}

const job = {
  operation: "media.validate",
  blob: new Blob(["abc"]),
  format: "mp4",
} as const;

describe("asset worker lifecycle", () => {
  afterEach(() => vi.useRealTimers());

  it("starts lazily, ignores another session and keeps the input Blob readable", async () => {
    const { fake, create, worker } = setup();
    expect(create).not.toHaveBeenCalled();
    const result = worker.run(job);
    const request = fake.postMessage.mock.calls[0]?.[0];
    fake.onmessage(
      new MessageEvent("message", {
        data: { ...request, session: 999, kind: "result", result: false },
      }),
    );
    fake.onmessage(
      new MessageEvent("message", {
        data: { ...request, kind: "result", result: true },
      }),
    );
    await expect(result).resolves.toBe(true);
    expect(await job.blob.text()).toBe("abc");
    worker.close();
  });

  it("terminates cancelled and timed-out jobs and recreates the Worker", async () => {
    vi.useFakeTimers();
    const { fake, create, worker } = setup();
    const signal = new AbortController();
    const cancelled = expect(
      worker.run(job, signal.signal),
    ).rejects.toMatchObject({ code: "cancelled" });
    signal.abort();
    await vi.advanceTimersByTimeAsync(100);
    await cancelled;
    const timeout = expect(worker.run(job)).rejects.toMatchObject({
      code: "timeout",
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await timeout;
    expect(create).toHaveBeenCalledTimes(2);
    expect(fake.terminate).toHaveBeenCalledTimes(2);
  });

  it("allows an active job to acknowledge cancellation", async () => {
    const { fake, worker } = setup();
    const controller = new AbortController();
    const result = worker.run(job, controller.signal);
    const request = fake.postMessage.mock.calls[0]?.[0];
    controller.abort();
    expect(fake.terminate).not.toHaveBeenCalled();
    expect(fake.postMessage.mock.calls[1]?.[0]).toMatchObject({
      kind: "cancel",
      id: request?.id,
    });
    fake.onmessage(
      new MessageEvent("message", { data: { ...request, kind: "cancelled" } }),
    );
    await expect(result).rejects.toMatchObject({ code: "cancelled" });
    expect(fake.terminate).toHaveBeenCalledOnce();
  });

  it("reports initialization failures", async () => {
    const worker = new AssetWorker(() => {
      throw new Error("startup failed");
    });
    await expect(worker.run(job)).rejects.toMatchObject({
      code: "unavailable",
    });
  });
});
