export type BuildProfile = "quick";

const profile = {
  name: "quick",
  entrypoints: ["background", "popup", "sidepanel"],
  outDir: ".output",
  archiveSuffix: "",
} as const;

export function buildProfile(name: string = "quick") {
  if (name !== "quick") {
    throw new Error(`Unknown FrilLens build profile: ${name}`);
  }
  return profile;
}
