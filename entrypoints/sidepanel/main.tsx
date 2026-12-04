import { createRoot } from "react-dom/client";
import { QuickAssetExplorer } from "../../components/assets/quick-popup";
import "../../styles/extension.css";

document.documentElement.lang = chrome.i18n.getUILanguage();
const root = document.getElementById("root");
if (!root) throw new Error("Missing side panel root");
createRoot(root).render(
  <QuickAssetExplorer layout="expanded" surface="sidepanel" />,
);
