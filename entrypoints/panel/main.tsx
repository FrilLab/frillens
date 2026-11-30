import { createRoot } from "react-dom/client";
import "./style.css";

document.documentElement.lang = chrome.i18n.getUILanguage();
const root = document.getElementById("root");
if (!root) throw new Error("Missing panel root");

createRoot(root).render(
  <main className="mx-auto max-w-3xl space-y-3 p-6">
    <h1 className="text-xl font-semibold">
      {chrome.i18n.getMessage("extensionName")}
    </h1>
    <p className="text-sm">{chrome.i18n.getMessage("panelDescription")}</p>
    <p className="text-sm opacity-70">
      {chrome.i18n.getMessage("panelStatus")}
    </p>
  </main>,
);
