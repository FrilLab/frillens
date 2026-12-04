export interface RecordedResourceScope {
  tabId: number;
  origin: string;
  timeOrigin: number;
}

export type RecordedResourceRead = {
  url: string;
  media?: true;
  font?: true;
};

export interface ResourceRequest extends RecordedResourceScope {
  action: "list" | "read";
  url?: string;
  media?: true;
  font?: true;
}

export interface ResourceBody {
  body?: string;
  mime?: string;
  reason?: string;
}

export interface RecordedResourceMetadata {
  url: string;
  observedSize?: number;
  mime?: string;
}

export interface RecordedResourceProvider {
  list(
    scope: RecordedResourceScope,
    signal: AbortSignal,
  ): Promise<RecordedResourceMetadata[] | null>;
  read(
    scope: RecordedResourceScope,
    request: RecordedResourceRead,
    signal: AbortSignal,
  ): Promise<ResourceBody | null>;
}

export type DevtoolsHelp = {
  shortcut(): Promise<string | null>;
  hint(shortcut: string | null): string;
};

export type StartRecordedResourceBroker = () => (tabId: number) => void;
