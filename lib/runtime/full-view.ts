import type {
  DevtoolsHelp,
  RecordedResourceProvider,
} from "../../types/recorded-resource";
import { devtoolsShortcut } from "./devtools-controls";
import { parseResourceBody, requestRecordedResource } from "./resource-bridge";
import { parseResourceMetadataList } from "./resource-metadata";
import { withOperationTimeout } from "./session";

export const recordedResourceProvider: RecordedResourceProvider = {
  async list(scope, signal) {
    const response = await withOperationTimeout(
      requestRecordedResource({ ...scope, action: "list" }),
      10000,
      signal,
    );
    return Array.isArray(response) ? parseResourceMetadataList(response) : null;
  },
  async read(scope, request, signal) {
    const response = await withOperationTimeout(
      requestRecordedResource({ ...scope, ...request, action: "read" }),
      29000,
      signal,
    ).catch(() => null);
    return parseResourceBody(response, request.media, request.font);
  },
};

export const devtoolsHelp: DevtoolsHelp = {
  async shortcut() {
    const { os } = await chrome.runtime.getPlatformInfo();
    return devtoolsShortcut(os);
  },
  hint(shortcut) {
    return shortcut
      ? chrome.i18n.getMessage("popupDevtoolsHint", shortcut)
      : chrome.i18n.getMessage("popupDevtoolsMenuHint");
  },
};
