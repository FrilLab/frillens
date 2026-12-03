import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";

const version = "0.2.126";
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
rmSync(out, { recursive: true, force: true });
execFileSync("wasm-bindgen", [
  "--target", "web", "--no-typescript", "--out-dir", out, "--out-name", "frillens",
  `${target}/wasm32-unknown-unknown/release/frillens_wasm.wasm`,
], { stdio: "inherit" });
