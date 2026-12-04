import { createRoot } from "react-dom/client";
import { Panel } from "../../components/panel";
import "../../styles/extension.css";

document.documentElement.lang = chrome.i18n.getUILanguage();
const root = document.getElementById("root");
if (!root) throw new Error("Missing panel root");

createRoot(root).render(<Panel />);
