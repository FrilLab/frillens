import type { DecoderJob, DecoderOutput } from "../../types/local-decoder";

export function localDecoder(signal: AbortSignal) {
  let worker: Worker | undefined;
  let pending:
    | { id: number; resolve(value: unknown): void; reject(reason: Error): void }
    | undefined;
  let nextId = 0;
  let tail: Promise<unknown> = Promise.resolve();
  let closed = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;

  function close() {
    closed = true;
    clearTimeout(deadline);
    signal.removeEventListener("abort", close);
    worker?.terminate();
    worker = undefined;
    pending?.reject(new Error("Local decoder unavailable"));
    pending = undefined;
  }
  signal.addEventListener("abort", close, { once: true });

  function run<T extends DecoderJob>(job: T): Promise<DecoderOutput<T>> {
    const decoded = tail.then(() => {
      signal.throwIfAborted();
      if (closed) throw new Error("Local decoder closed");
      if (!worker) {
        worker = new Worker(
          new URL("./local-decoder.worker.ts", import.meta.url),
          { type: "module" },
        );
        worker.onmessage = ({ data }) => {
          if (!pending || data.id !== pending.id) return;
          const { resolve, reject } = pending;
          pending = undefined;
          if (data.result) resolve(data.result);
          else reject(new Error("Local decoding failed"));
        };
        worker.onerror = close;
        worker.onmessageerror = close;
        deadline = setTimeout(close, 15_000);
      }
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending = { id, resolve, reject };
        // Preserve the parser's bufferView for accessors that share it.
        const bytes = job.bytes.slice(0);
        worker?.postMessage({ id, job: { ...job, bytes } }, [bytes]);
      });
    });
    tail = decoded.catch(() => {});
    return decoded as Promise<DecoderOutput<T>>;
  }
  return { run, close };
}
