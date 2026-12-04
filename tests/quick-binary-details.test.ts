import { afterEach, expect, it, vi } from "vitest";
import { inspectQuickBinaryDetails } from "../lib/assets/quick-binary-details";

afterEach(() => vi.unstubAllGlobals());

it("reuses bounded metadata only for the same MIME, complete bytes and document scope", async () => {
  const values: Record<string, unknown> = {};
  vi.stubGlobal("chrome", {
    storage: {
      session: {
        get: async (key: string) => ({ [key]: values[key] }),
        set: async (record: Record<string, unknown>) =>
          Object.assign(values, record),
      },
    },
  });
  const inspect = vi.fn(async () => ({ bitDepth: 8 }));
  const scope = {
    tabId: 1,
    windowId: 3,
    documentId: "first",
    origin: "https://fixture.test",
    href: "https://fixture.test/model",
    generation: "first",
  };
  const signal = new AbortController().signal;
  const png = (content: string) => new Blob([content], { type: "image/png" });

  expect(
    await inspectQuickBinaryDetails(scope, png("sample"), signal, inspect),
  ).toEqual({ bitDepth: 8 });
  await inspectQuickBinaryDetails(scope, png("sample"), signal, inspect);
  expect(inspect).toHaveBeenCalledTimes(1);
  await inspectQuickBinaryDetails(scope, png("samplf"), signal, inspect);
  await inspectQuickBinaryDetails(
    scope,
    new Blob(["sample"], { type: "image/jpeg" }),
    signal,
    inspect,
  );
  await inspectQuickBinaryDetails(
    { ...scope, generation: "new" },
    png("sample"),
    signal,
    inspect,
  );
  await inspectQuickBinaryDetails(
    { ...scope, href: `${scope.href}/route` },
    png("sample"),
    signal,
    inspect,
  );
  expect(inspect).toHaveBeenCalledTimes(5);
  expect(JSON.stringify(values)).not.toContain(scope.href);
  expect(JSON.stringify(values)).not.toContain("sample");
});
