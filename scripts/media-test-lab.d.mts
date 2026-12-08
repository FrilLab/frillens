export interface MediaLabRoute {
  status: number;
  content: Buffer;
  mime: string;
}

export interface MediaLabInstance {
  primaryOrigin: string;
  crossOrigin: string;
  routes: Map<string, MediaLabRoute>;
  buffers: {
    mp4Bytes: Buffer;
    videoOnlyBytes: Buffer;
    audioOnlyBytes: Buffer;
    wavBytes: Buffer;
    webmBytes: Buffer;
  };
  close: () => Promise<void>;
}

export function hasFfmpegToolchain(): boolean;
export function startMediaTestLab(options?: {
  primaryHost?: string;
  crossOriginHost?: string;
}): Promise<MediaLabInstance>;
