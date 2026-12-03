import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

const version = "0.2.130";
let installed;
try {
  installed = execFileSync("wasm-bindgen", ["--version"], { encoding: "utf8" }).trim();
} catch {
  // The diagnostic below also covers a missing executable.
}
if (installed !== `wasm-bindgen ${version}`) {
  throw new Error(`Install the pinned CLI with cargo install wasm-bindgen-cli --version ${version} --locked`);
}
const target = "target/frillens-extension";
execFileSync("cargo", ["build", "--locked", "--release", "--package", "frillens-wasm", "--target", "wasm32-unknown-unknown", "--target-dir", target], { stdio: "inherit" });
const out = "public/wasm";
const generated = mkdtempSync(join(target, "bindings-"));
try {
  execFileSync("wasm-bindgen", [
    "--target", "web", "--no-typescript", "--out-dir", generated, "--out-name", "frillens",
    `${target}/wasm32-unknown-unknown/release/frillens_wasm.wasm`,
  ], { stdio: "inherit" });
  mkdirSync(out, { recursive: true });
  for (const file of ["frillens_bg.wasm", "frillens.js"]) {
    renameSync(join(generated, file), join(out, file));
  }
} finally {
  rmSync(generated, { recursive: true, force: true });
}
