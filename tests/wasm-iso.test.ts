import { expect, it, vi } from "vitest";
import { inspectIso } from "../lib/wasm/iso";

vi.mock("../lib/wasm/loader", () => ({
  loadCore: async () => {
    throw new Error("WASM unavailable");
  },
}));

it("reports unavailable without consuming the source or returning valid", async () => {
  const source = { [Symbol.asyncIterator]: vi.fn() };
  const result = await inspectIso(source, false, new AbortController().signal);
  expect(result).toEqual({ status: "unavailable", bytes: 0 });
  expect(source[Symbol.asyncIterator]).not.toHaveBeenCalled();
});
