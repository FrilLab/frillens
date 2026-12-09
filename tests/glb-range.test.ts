import { expect, it, vi } from "vitest";
import {
  fetchObservedGlbRange,
  sampleGlbRanges,
} from "../lib/assets/glb-range";

function fixture() {
  const size = 100 * 1024 * 1024;
  const bytes = new Uint8Array(32);
  const view = new DataView(bytes.buffer);
  [
    0x46546c67,
    2,
    size,
    4,
    0x4e4f534a,
    0x20207d7b,
    size - 32,
    0x004e4942,
  ].forEach((value, index) => {
    view.setUint32(index * 4, value, true);
  });
  return { size, bytes };
}

it("reads only the layout and JSON using a consistent strong validator", async () => {
  const { size, bytes } = fixture();
  const fetch = vi.fn(
    async (offset: number, length: number, _tag: string | null) => ({
      tag: '"stable"',
      total: size,
      body: Buffer.from(bytes.slice(offset, offset + length)).toString(
        "base64",
      ),
    }),
  );
  const result = await sampleGlbRanges(fetch, new AbortController().signal);
  expect(result.size).toBe(size);
  expect(fetch.mock.calls).toEqual([
    [0, 12, null],
    [12, 8, '"stable"'],
    [24, 8, '"stable"'],
    [20, 4, '"stable"'],
  ]);
});

it("rejects changed resource identity and stops issuing ranges after cancellation", async () => {
  const { size, bytes } = fixture();
  const first = {
    tag: '"stable"',
    total: size,
    body: Buffer.from(bytes.slice(0, 12)).toString("base64"),
  };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce({ ...first, tag: '"changed"' });
  await expect(
    sampleGlbRanges(fetch, new AbortController().signal),
  ).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(2);
  const signal = new AbortController();
  signal.abort();
  await expect(sampleGlbRanges(fetch, signal.signal)).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("allows only opted-in credentialless CORS range reads for external GLBs", async () => {
  const { size, bytes } = fixture();
  const url = "https://cdn.test/model.glb";
  const origin = "https://example.test";
  const fetchMock = vi.fn(
    async () =>
      new Response(bytes.slice(0, 12), {
        status: 206,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Range": `bytes 0-11/${size}`,
          ETag: '"stable"',
        },
      }),
  );
  vi.stubGlobal("location", { origin });
  vi.stubGlobal("fetch", fetchMock);
  try {
    expect(await fetchObservedGlbRange(url, origin, 0, 12, null)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      await fetchObservedGlbRange(url, origin, 0, 12, null, true),
    ).toMatchObject({ total: size, tag: '"stable"' });
    expect(fetchMock).toHaveBeenCalledWith(
      url,
      expect.objectContaining({
        mode: "cors",
        credentials: "omit",
        redirect: "error",
        headers: { Range: "bytes=0-11" },
      }),
    );
    expect(
      await fetchObservedGlbRange(url, "https://other.test", 0, 12, null, true),
    ).toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});
