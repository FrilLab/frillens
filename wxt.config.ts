import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "wxt";

export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  vite: () => ({ plugins: [tailwindcss()], worker: { format: "es" } }),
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
