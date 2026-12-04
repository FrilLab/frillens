import type {
  DevtoolsHelp,
  RecordedResourceProvider,
  StartRecordedResourceBroker,
} from "../../types/recorded-resource";

export const recordedResourceProvider = undefined as
  | RecordedResourceProvider
  | undefined;
export const devtoolsHelp = undefined as DevtoolsHelp | undefined;
export const startRecordedResourceBroker = undefined as
  | StartRecordedResourceBroker
  | undefined;

export const inspectShaderJob = undefined as
  | typeof import("../shaders/worker").inspectShaderJob
  | undefined;
