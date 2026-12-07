import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type OutputChunk } from "wxt";

import { buildProfile } from "./config/build-profile";
import { localDecoders, mediaInfoWasmPlugin } from "./config/local-decoders";
import { writePackageInventory } from "./config/package-inventory";

export function createExtensionConfig(name?: string) {
  const profile = buildProfile(name);
  const full = profile.name === "full";
  const workerChunks = new Map<string, OutputChunk>();
  return defineConfig({
    filterEntrypoints: [...profile.entrypoints],
    outDir: profile.outDir,
    zip: {
      artifactTemplate: `{{name}}-{{packageVersion}}-{{browser}}${profile.archiveSuffix}{{modeSuffix}}.zip`,
    },
    alias: {
      "#profile-shader": profile.shaderWorker,
      "#profile-background": full
        ? "lib/runtime/full-background.ts"
        : "lib/runtime/quick-profile.ts",
      "#profile-view": full
        ? "lib/runtime/full-view.ts"
        : "lib/runtime/quick-profile.ts",
    },
    hooks: {
      "build:before": () => workerChunks.clear(),
      "build:done": (wxt, output) =>
        writePackageInventory(wxt, output, profile.name, [
          ...workerChunks.values(),
        ]),
    },
    modules: ["@wxt-dev/module-react"],
    vite: () => ({
      plugins: [tailwindcss(), mediaInfoWasmPlugin()],
      worker: {
        format: "es",
        plugins: () => [
          mediaInfoWasmPlugin(),
          localDecoders(),
          {
            name: "frillens-worker-inventory",
            generateBundle(_options, bundle) {
              for (const file of Object.values(bundle)) {
                if (file.type === "chunk") {
                  workerChunks.set(file.fileName, {
                    type: "chunk",
                    fileName: file.fileName,
                    moduleIds: file.moduleIds,
                  });
                }
              }
            },
          },
        ],
      },
    }),
    manifest: {
      name: "__MSG_extensionName__",
      description: "__MSG_extensionDescription__",
      default_locale: "en",
      version: "0.1.0",
      content_security_policy: {
        extension_pages:
          "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';",
      },
      permissions: [
        "activeTab",
        "downloads",
        "scripting",
        "sidePanel",
        "storage",
      ],
      optional_host_permissions: ["http://*/*", "https://*/*"],
      icons: {
        16: "/icon/icon-16.png",
        32: "/icon/icon-32.png",
        48: "/icon/icon-48.png",
        128: "/icon/icon-128.png",
      },
      action: {
        default_title: "__MSG_extensionName__",
        default_icon: {
          16: "/icon/icon-16.png",
          32: "/icon/icon-32.png",
        },
      },
    },
  });
}

export default createExtensionConfig();
