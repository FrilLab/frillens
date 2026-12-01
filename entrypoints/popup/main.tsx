import { createRoot } from "react-dom/client";
import "../panel/style.css";

const message = (key: string) => chrome.i18n.getMessage(key);

function Popup() {
  return (
    <main className="w-[320px] space-y-3 p-4">
      <header className="border-b border-border pb-3">
        <h1 className="text-base font-semibold">
          <span className="text-[#1186ce]">Fril</span>Lens
        </h1>
        <p className="text-xs text-muted">{message("panelDescription")}</p>
      </header>
      <h2 className="text-sm font-medium">{message("popupTitle")}</h2>
      <ol className="list-decimal space-y-2 pl-4 text-sm">
        <li>
          {message("popupStepOpen")}
          <div className="mt-1 space-y-1 text-xs text-muted">
            <div>
              macOS: <kbd>⌘ + ⌥ + I</kbd>
            </div>
            <div>
              Windows / Linux: <kbd>Ctrl + Shift + I</kbd>
            </div>
          </div>
        </li>
        <li>{message("popupStepPanel")}</li>
        <li>{message("popupStepStart")}</li>
      </ol>
      <p className="border-t border-border pt-3 text-xs text-muted">
        {message("popupNote")}
      </p>
    </main>
  );
}

document.documentElement.lang = chrome.i18n.getUILanguage();
const root = document.getElementById("root");
if (!root) throw new Error("Missing popup root");
createRoot(root).render(<Popup />);
