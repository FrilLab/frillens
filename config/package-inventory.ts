import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { BuildOutput, OutputChunk, Wxt } from "wxt";
import type { BuildProfile } from "./build-profile";

export function writePackageInventory(
  wxt: Wxt,
  output: Readonly<BuildOutput>,
  profile: BuildProfile,
  workerChunks: OutputChunk[],
) {
  const { outDir, root } = wxt.config;
  const rootPrefix = `${root.replaceAll("\\", "/")}/`;
  const files = readdirSync(outDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      relative(outDir, join(entry.parentPath, entry.name)).replaceAll(
        "\\",
        "/",
      ),
    )
    .sort();
  const hashes = Object.fromEntries(
    files.map((file) => [
      file,
      createHash("sha256")
        .update(readFileSync(join(outDir, file)))
        .digest("hex"),
    ]),
  );
  const chunks = [
    ...output.steps.flatMap(({ chunks }) => chunks),
    ...workerChunks,
  ].flatMap((chunk) =>
    chunk.type === "chunk"
      ? [
          {
            file: chunk.fileName,
            modules: chunk.moduleIds.map((id) => {
              const normalized = id.replaceAll("\\", "/");
              return normalized.startsWith(rootPrefix)
                ? normalized.slice(rootPrefix.length)
                : normalized;
            }),
          },
        ]
      : [],
  );
  const entrypoints = output.steps
    .flatMap(({ entrypoints }) =>
      [entrypoints].flat().map((entry) => entry.name),
    )
    .sort();
  // Keep build evidence beside the unpacked extension, outside the release ZIP.
  writeFileSync(
    `${outDir}.inventory.json`,
    JSON.stringify({ profile, entrypoints, hashes, chunks }),
  );
}
