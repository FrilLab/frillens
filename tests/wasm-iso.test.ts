import { expect, it, vi } from "vitest";
import { inspectMediaContainer } from "../lib/wasm/iso";

vi.mock("../lib/wasm/loader", () => ({
  loadCore: async () => {
    throw new Error("WASM unavailable");
  },
}));

it("reports unavailable without consuming the source or returning valid", async () => {
  const source = { [Symbol.asyncIterator]: vi.fn() };
  const result = await inspectMediaContainer(
    source,
    "mp4",
    new AbortController().signal,
  );
  expect(result).toEqual({ status: "unavailable", bytes: 0 });
  expect(source[Symbol.asyncIterator]).not.toHaveBeenCalled();
});
