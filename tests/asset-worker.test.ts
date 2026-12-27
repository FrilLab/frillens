import { afterEach, describe, expect, it, vi } from "vitest";
import { markTaskPriority } from "../lib/runtime/task-priority";
import { AssetWorker, createAssetWorkerPool } from "../lib/workers/client";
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
  operation: "model.render-admission",
  blob: new Blob(["abc"]),
  format: "glb",
} as const;

describe("asset worker lifecycle", () => {
  afterEach(() => vi.useRealTimers());

  it("does not queue font inspection behind an interactive model job", async () => {
    const lanes = [setup(), setup(), setup(), setup()];
    let next = 0;
    const pool = createAssetWorkerPool(() => {
      const lane = lanes[next++];
      if (!lane) throw new Error("Missing lane");
      return lane.worker;
    });
    const model = expect(pool.run(job)).rejects.toMatchObject({
      code: "cancelled",
    });
    const font = expect(
      pool.run({
        operation: "font.inspect",
        blob: new Blob(["font"]),
        format: "woff2",
      }),
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(lanes[0]?.fake.postMessage).toHaveBeenCalledOnce();
    expect(lanes[1]?.create).not.toHaveBeenCalled();
    expect(lanes[2]?.fake.postMessage).toHaveBeenCalledOnce();
    pool.close();
    await Promise.all([model, font]);
  });

  it("starts manual work before queued automatic work without preemption", async () => {
    const { fake, worker } = setup();
    const auto = markTaskPriority(new AbortController().signal, "automatic");
    const manual = new AbortController().signal;
    const active = worker.run(job, auto);
    const background = worker.run(job, auto);
    const foreground = worker.run(job, manual);
    expect(fake.postMessage).toHaveBeenCalledOnce();
    function finish(index: number) {
      const request = fake.postMessage.mock.calls[index]?.[0];
      fake.onmessage(
        new MessageEvent("message", {
          data: { ...request, kind: "result", result: { allowed: true } },
        }),
      );
      return request?.id;
    }
    expect(finish(0)).toBe(1);
    expect(finish(1)).toBe(3);
    expect(finish(2)).toBe(2);
    await Promise.all([active, background, foreground]);
    worker.close();
  });

  it("starts an archive job independently of a running stream", async () => {
    const lanes = [setup(), setup(), setup(), setup()];
    let next = 0;
    const pool = createAssetWorkerPool(() => {
      const lane = lanes[next++];
      if (!lane) throw new Error("Missing lane");
      return lane.worker;
    });
    const stream = expect(
      pool.run({
        operation: "raster.stream",
        stream: new ReadableStream<Uint8Array>(),
        size: null,
        format: "png",
      }),
    ).rejects.toMatchObject({ code: "cancelled" });
    const archive = expect(
      pool.run({
        operation: "archive.write",
        entries: [],
        output: new WritableStream<Uint8Array>(),
      }),
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(lanes[1]?.fake.postMessage).toHaveBeenCalledOnce();
    expect(lanes[3]?.fake.postMessage).toHaveBeenCalledOnce();
    pool.close();
    await Promise.all([stream, archive]);
  });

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
        data: { ...request, kind: "result", result: { allowed: true } },
      }),
    );
    await expect(result).resolves.toEqual({ allowed: true });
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

  it("enforces the large-stream timeout and transfers stream ownership", async () => {
    vi.useFakeTimers();
    const { fake, worker } = setup();
    const stream = new ReadableStream<Uint8Array>();
    const waiting = expect(
      worker.run({
        operation: "raster.stream",
        stream,
        format: "png",
        size: 100 * 1024 * 1024,
      }),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(fake.postMessage.mock.calls[0]).toEqual([
      expect.objectContaining({ job: expect.objectContaining({ stream }) }),
      [stream],
    ]);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(fake.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(fake.terminate).toHaveBeenCalledOnce();
  });

  it("transfers GLB streams and allows bounded long-running validation", async () => {
    vi.useFakeTimers();
    const { fake, worker } = setup();
    const stream = new ReadableStream<Uint8Array>();
    const waiting = expect(
      worker.run({
        operation: "model.stream",
        stream,
        size: null,
        preview: "card",
      }),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(fake.postMessage.mock.calls[0]).toEqual([
      expect.objectContaining({ job: expect.objectContaining({ stream }) }),
      [stream],
    ]);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(fake.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
  });

  it("keeps a moving GLB stream alive and stops one that stalls", async () => {
    vi.useFakeTimers();
    const { fake, worker } = setup();
    const progress = vi.fn();
    const waiting = expect(
      worker.run(
        {
          operation: "model.stream",
          stream: new ReadableStream<Uint8Array>(),
          size: 100,
          preview: "detail",
        },
        undefined,
        progress,
      ),
    ).rejects.toMatchObject({ code: "timeout" });
    const { id, session } = fake.postMessage.mock.calls[0]?.[0] ?? {};
    const report = (completed: number, stage: unknown) =>
      fake.onmessage(
        new MessageEvent("message", {
          data: { id, session, kind: "progress", completed, total: 100, stage },
        }),
      );
    for (let step = 1; step <= 3; step++) {
      await vi.advanceTimersByTimeAsync(100_000);
      report(step, step === 3 ? "unknown" : "download");
    }
    expect(progress.mock.calls).toEqual([
      [1, 100, "download"],
      [2, 100, "download"],
      [3, 100, undefined],
    ]);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(fake.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(fake.terminate).toHaveBeenCalledOnce();
  });

  it("expires queued jobs without terminating the running job", async () => {
    vi.useFakeTimers();
    const { fake, worker } = setup();
    const running = worker.run({
      operation: "raster.stream",
      stream: new ReadableStream(),
      format: "png",
      size: null,
    });
    const queued = expect(worker.run(job)).rejects.toMatchObject({
      code: "queue_timeout",
    });
    await vi.advanceTimersByTimeAsync(20_000);
    await queued;
    expect(fake.terminate).not.toHaveBeenCalled();
    const cancellation = expect(running).rejects.toMatchObject({
      code: "cancelled",
    });
    worker.close();
    await cancellation;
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
