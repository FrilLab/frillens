export type BuildProfile = "quick" | "full";

const quickEntrypoints = ["background", "popup", "sidepanel"];

const profiles = {
  quick: {
    name: "quick",
    entrypoints: quickEntrypoints,
    outDir: ".output",
    archiveSuffix: "",
    shaderWorker: "lib/runtime/quick-profile.ts",
  },
  full: {
    name: "full",
    entrypoints: [...quickEntrypoints, "devtools", "panel"],
    outDir: ".output/full",
    archiveSuffix: "-full",
    shaderWorker: "lib/shaders/worker.ts",
  },
} as const;

export function buildProfile(name: string = "quick") {
  if (name !== "quick" && name !== "full") {
    throw new Error(`Unknown FrilLens build profile: ${name}`);
  }
  return profiles[name];
}
