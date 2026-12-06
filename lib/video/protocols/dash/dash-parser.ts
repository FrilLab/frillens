import type {
  AudioTrack,
  ByteRange,
  MediaSegmentRef,
  SubtitleTrack,
  VideoContainerFormat,
  VideoVariant,
} from "../../../../types/video";
import {
  resolveManifestUrl,
  validateDashManifestText,
} from "../../security/manifest-validation";
import { DEFAULT_VIDEO_BUDGET } from "../../security/media-policy";

export interface DashRepresentationSegments {
  representationId: string;
  initSegmentUrl?: string | undefined;
  initSegmentByteRange?: ByteRange | undefined;
  segments: MediaSegmentRef[];
  unsupportedReason?: string | undefined;
}

export interface ParsedDashManifest {
  url: string;
  type: "static" | "dynamic";
  isLive: boolean;
  duration?: number;
  minimumUpdatePeriod?: number;
  variants: VideoVariant[];
  audioTracks: AudioTrack[];
  subtitleTracks: SubtitleTrack[];
  contentProtectionSchemes: string[];
  segmentsByRepId: Record<string, DashRepresentationSegments>;
  periodCount: number;
}

interface XmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

/**
 * Safe, bounded, XXE-free XML parser that works identically in Workers,
 * Node tests, and browser views without external entity expansion.
 */
function parseXmlSafe(
  xml: string,
  maxDepth = DEFAULT_VIDEO_BUDGET.maxXmlDepth,
): XmlNode {
  let pos = 0;
  const len = xml.length;

  function decodeEntities(value: string): string {
    // Decode each reference in the original input exactly once. Replacements
    // are never scanned again, so an encoded ampersand remains literal.
    return value.replace(
      /&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g,
      (_, entity: string) => {
        switch (entity) {
          case "amp":
            return "&";
          case "lt":
            return "<";
          case "gt":
            return ">";
          case "quot":
            return '"';
          case "apos":
            return "'";
          default: {
            const hex = entity.startsWith("#x");
            const num = Number.parseInt(
              entity.slice(hex ? 2 : 1),
              hex ? 16 : 10,
            );
            return Number.isSafeInteger(num) && num > 0 && num <= 0x10ffff
              ? String.fromCodePoint(num)
              : "";
          }
        }
      },
    );
  }

  function skipWsAndComments() {
    while (pos < len) {
      while (pos < len && /\s/.test(xml[pos] ?? "")) pos++;
      if (xml.startsWith("<!--", pos)) {
        const end = xml.indexOf("-->", pos + 4);
        if (end === -1) throw new Error("unterminated_xml_comment");
        pos = end + 3;
      } else if (xml.startsWith("<?", pos)) {
        const end = xml.indexOf("?>", pos + 2);
        if (end === -1) throw new Error("unterminated_xml_pi");
        pos = end + 2;
      } else {
        break;
      }
    }
  }

  function parseElement(depth: number): XmlNode {
    if (depth > maxDepth) throw new Error("xml_max_depth_exceeded");
    skipWsAndComments();
    if (xml[pos] !== "<") throw new Error("expected_xml_tag");
    pos++; // '<'
    const tagStart = pos;
    while (pos < len && !/[\s/>]/.test(xml[pos] ?? "")) pos++;
    const rawTag = xml.slice(tagStart, pos);
    const tag = rawTag.includes(":")
      ? (rawTag.split(":").pop() ?? rawTag)
      : rawTag;
    if (!tag) throw new Error("empty_xml_tag");

    const attrs: Record<string, string> = {};
    while (pos < len) {
      while (pos < len && /\s/.test(xml[pos] ?? "")) pos++;
      if (xml[pos] === "/" && xml[pos + 1] === ">") {
        pos += 2;
        return { tag, attrs, children: [], text: "" };
      }
      if (xml[pos] === ">") {
        pos++;
        break;
      }
      const attrStart = pos;
      while (pos < len && !/[\s=/>]/.test(xml[pos] ?? "")) pos++;
      const attrName = xml.slice(attrStart, pos);
      while (pos < len && /\s/.test(xml[pos] ?? "")) pos++;
      let attrVal = "";
      if (xml[pos] === "=") {
        pos++;
        while (pos < len && /\s/.test(xml[pos] ?? "")) pos++;
        const quote = xml[pos];
        if (quote === '"' || quote === "'") {
          pos++;
          const valStart = pos;
          const end = xml.indexOf(quote, pos);
          if (end === -1) throw new Error("unterminated_xml_attribute");
          attrVal = decodeEntities(xml.slice(valStart, end));
          pos = end + 1;
        }
      }
      if (attrName) attrs[attrName] = attrVal;
    }

    const children: XmlNode[] = [];
    let text = "";
    while (pos < len) {
      if (xml.startsWith("<!--", pos)) {
        const end = xml.indexOf("-->", pos + 4);
        if (end === -1) throw new Error("unterminated_xml_comment");
        pos = end + 3;
        continue;
      }
      if (xml.startsWith("<![CDATA[", pos)) {
        const end = xml.indexOf("]]>", pos + 9);
        if (end === -1) throw new Error("unterminated_cdata");
        text += xml.slice(pos + 9, end);
        pos = end + 3;
        continue;
      }
      if (xml.startsWith("</", pos)) {
        const closeEnd = xml.indexOf(">", pos + 2);
        if (closeEnd === -1) throw new Error("unterminated_closing_tag");
        pos = closeEnd + 1;
        break;
      }
      if (xml[pos] === "<") {
        children.push(parseElement(depth + 1));
      } else {
        const nextTag = xml.indexOf("<", pos);
        if (nextTag === -1) {
          text += decodeEntities(xml.slice(pos));
          pos = len;
        } else {
          text += decodeEntities(xml.slice(pos, nextTag));
          pos = nextTag;
        }
      }
    }

    return { tag, attrs, children, text: text.trim() };
  }

  const root = parseElement(0);
  if (root.tag !== "MPD") throw new Error("missing_mpd_root");
  return root;
}

/**
 * Parses an ISO 8601 duration string (e.g., "PT1H2M3.5S") into seconds.
 */
export function parseIso8601Duration(value?: string): number | undefined {
  if (!value) return undefined;
  const match =
    /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(
      value.trim(),
    );
  if (!match) return undefined;
  const days = Number.parseFloat(match[3] ?? "0");
  const hours = Number.parseFloat(match[4] ?? "0");
  const minutes = Number.parseFloat(match[5] ?? "0");
  const seconds = Number.parseFloat(match[6] ?? "0");
  const total = days * 86400 + hours * 3600 + minutes * 60 + seconds;
  return Number.isFinite(total) && total >= 0 ? total : undefined;
}

function parseFrameRate(raw?: string): number | undefined {
  if (!raw) return undefined;
  if (raw.includes("/")) {
    const [num, den] = raw.split("/").map((v) => Number.parseFloat(v));
    if (num && den && den > 0) return Number((num / den).toFixed(3));
    return undefined;
  }
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function parseRangeAttr(raw?: string): ByteRange | undefined {
  if (!raw) return undefined;
  const [startStr, endStr] = raw.split("-");
  const start = Number.parseInt(startStr ?? "", 10);
  const end = Number.parseInt(endStr ?? "", 10);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start
  ) {
    return undefined;
  }
  return { start, end };
}

function child(node: XmlNode, tag: string): XmlNode | undefined {
  return node.children.find((c) => c.tag === tag);
}

function children(node: XmlNode, tag: string): XmlNode[] {
  return node.children.filter((c) => c.tag === tag);
}

function resolveBaseUrl(parentBase: string, node: XmlNode): string {
  const baseNode = child(node, "BaseURL");
  if (!baseNode?.text) return parentBase;
  return resolveManifestUrl(baseNode.text, parentBase) ?? parentBase;
}

function expandDashTemplate(
  template: string,
  vars: {
    representationId: string;
    number?: number | undefined;
    bandwidth?: number | undefined;
    time?: number | undefined;
  },
): string {
  return template.replace(
    /\$(RepresentationID|Number|Bandwidth|Time)(?:%0(\d+)d)?\$|\$\$/g,
    (match, token: string | undefined, widthStr: string | undefined) => {
      if (match === "$$") return "$";
      if (token === "RepresentationID") return vars.representationId;
      let numeric: number | undefined;
      if (token === "Number") numeric = vars.number;
      else if (token === "Bandwidth") numeric = vars.bandwidth;
      else if (token === "Time") numeric = vars.time;
      if (numeric === undefined) return match;
      const str = String(numeric);
      const pad = widthStr ? Number.parseInt(widthStr, 10) : 0;
      return pad > 0 ? str.padStart(pad, "0") : str;
    },
  );
}

function collectProtectionSchemes(node: XmlNode, target: Set<string>) {
  for (const cp of children(node, "ContentProtection")) {
    const scheme = cp.attrs.schemeIdUri || cp.attrs.value || "unknown_drm";
    target.add(scheme);
  }
}

function inferDashContainer(mimeType?: string): VideoContainerFormat {
  const lower = (mimeType ?? "").toLowerCase();
  if (lower.includes("webm")) {
    return lower.startsWith("audio/") ? "webm_audio" : "webm";
  }
  if (lower.includes("mp4")) {
    return lower.startsWith("audio/") ? "m4a" : "fmp4";
  }
  return "dash";
}

function buildSegmentsForRepresentation(
  repId: string,
  bandwidth: number | undefined,
  baseUrl: string,
  periodDuration: number | undefined,
  repNode: XmlNode,
  setNode: XmlNode,
  periodNode: XmlNode,
  maxSegments: number,
): DashRepresentationSegments {
  const segTemplate =
    child(repNode, "SegmentTemplate") ??
    child(setNode, "SegmentTemplate") ??
    child(periodNode, "SegmentTemplate");
  const segList =
    child(repNode, "SegmentList") ??
    child(setNode, "SegmentList") ??
    child(periodNode, "SegmentList");
  const segBase =
    child(repNode, "SegmentBase") ??
    child(setNode, "SegmentBase") ??
    child(periodNode, "SegmentBase");

  // 1. SegmentTemplate (SegmentTimeline or fixed duration)
  if (segTemplate) {
    const timescale =
      Number.parseInt(segTemplate.attrs.timescale ?? "1", 10) || 1;
    const startNumber =
      Number.parseInt(segTemplate.attrs.startNumber ?? "1", 10) || 1;
    const initTemplate = segTemplate.attrs.initialization;
    const mediaTemplate = segTemplate.attrs.media;
    const initSegmentUrl = initTemplate
      ? (resolveManifestUrl(
          expandDashTemplate(initTemplate, {
            representationId: repId,
            bandwidth,
          }),
          baseUrl,
        ) ?? undefined)
      : undefined;

    const segments: MediaSegmentRef[] = [];
    const timeline = child(segTemplate, "SegmentTimeline");

    if (timeline && mediaTemplate) {
      let currentTime = 0;
      let segNum = startNumber;
      for (const sNode of children(timeline, "S")) {
        if (sNode.attrs.t !== undefined) {
          const parsedT = Number.parseInt(sNode.attrs.t, 10);
          if (Number.isSafeInteger(parsedT) && parsedT >= 0) {
            currentTime = parsedT;
          }
        }
        const d = Number.parseInt(sNode.attrs.d ?? "0", 10);
        if (!Number.isSafeInteger(d) || d <= 0) continue;
        const rRaw =
          sNode.attrs.r !== undefined ? Number.parseInt(sNode.attrs.r, 10) : 0;
        let repeatCount = Number.isSafeInteger(rRaw) ? rRaw : 0;
        if (repeatCount < 0) {
          // r="-1" means repeat until end of period
          if (periodDuration && periodDuration > 0) {
            const remainingTicks = periodDuration * timescale - currentTime;
            repeatCount = Math.max(0, Math.ceil(remainingTicks / d) - 1);
          } else {
            repeatCount = 0;
          }
        }
        for (let k = 0; k <= repeatCount; k++) {
          if (segments.length >= maxSegments) {
            throw new Error("manifest_segment_limit_exceeded");
          }
          const expanded = expandDashTemplate(mediaTemplate, {
            representationId: repId,
            number: segNum,
            bandwidth,
            time: currentTime,
          });
          const resolved = resolveManifestUrl(expanded, baseUrl);
          if (resolved) {
            const durSec = d / timescale;
            segments.push({
              index: segments.length,
              url: resolved,
              duration: durSec,
              sequenceNumber: segNum,
              initSegmentUrl,
              startTime: currentTime / timescale,
              endTime: (currentTime + d) / timescale,
            });
          }
          currentTime += d;
          segNum++;
        }
      }
      return { representationId: repId, initSegmentUrl, segments };
    }

    const durationAttr = Number.parseInt(segTemplate.attrs.duration ?? "0", 10);
    if (
      mediaTemplate &&
      durationAttr > 0 &&
      periodDuration &&
      periodDuration > 0
    ) {
      const segDurSec = durationAttr / timescale;
      const count = Math.min(
        maxSegments,
        Math.max(1, Math.ceil(periodDuration / segDurSec)),
      );
      for (let i = 0; i < count; i++) {
        const segNum = startNumber + i;
        const expanded = expandDashTemplate(mediaTemplate, {
          representationId: repId,
          number: segNum,
          bandwidth,
          time: i * durationAttr,
        });
        const resolved = resolveManifestUrl(expanded, baseUrl);
        if (resolved) {
          segments.push({
            index: segments.length,
            url: resolved,
            duration: segDurSec,
            sequenceNumber: segNum,
            initSegmentUrl,
            startTime: i * segDurSec,
            endTime: (i + 1) * segDurSec,
          });
        }
      }
      return { representationId: repId, initSegmentUrl, segments };
    }

    return {
      representationId: repId,
      initSegmentUrl,
      segments,
      unsupportedReason:
        segments.length === 0 ? "dash_segment_template_unresolved" : undefined,
    };
  }

  // 2. SegmentList
  if (segList) {
    const timescale = Number.parseInt(segList.attrs.timescale ?? "1", 10) || 1;
    const durationTicks = Number.parseInt(segList.attrs.duration ?? "0", 10);
    const segDurSec = durationTicks > 0 ? durationTicks / timescale : 0;
    const startNumber =
      Number.parseInt(segList.attrs.startNumber ?? "1", 10) || 1;
    const initNode = child(segList, "Initialization");
    const initSegmentUrl = initNode?.attrs.sourceURL
      ? (resolveManifestUrl(initNode.attrs.sourceURL, baseUrl) ?? undefined)
      : initNode?.attrs.range
        ? baseUrl
        : undefined;
    const initSegmentByteRange = parseRangeAttr(initNode?.attrs.range);

    const segments: MediaSegmentRef[] = [];
    for (const segUrlNode of children(segList, "SegmentURL")) {
      if (segments.length >= maxSegments) {
        throw new Error("manifest_segment_limit_exceeded");
      }
      const resolved = segUrlNode.attrs.media
        ? resolveManifestUrl(segUrlNode.attrs.media, baseUrl)
        : baseUrl;
      if (!resolved) continue;
      const byteRange = parseRangeAttr(segUrlNode.attrs.mediaRange);
      segments.push({
        index: segments.length,
        url: resolved,
        duration: segDurSec,
        sequenceNumber: startNumber + segments.length,
        ...(byteRange ? { byteRange } : {}),
        ...(initSegmentUrl ? { initSegmentUrl } : {}),
        ...(initSegmentByteRange ? { initSegmentByteRange } : {}),
        startTime: segments.length * segDurSec,
        endTime: (segments.length + 1) * segDurSec,
      });
    }
    return {
      representationId: repId,
      initSegmentUrl,
      initSegmentByteRange,
      segments,
    };
  }

  // 3. SegmentBase (single-file byte-range or direct BaseURL)
  if (segBase) {
    const initNode = child(segBase, "Initialization");
    const initSegmentByteRange = parseRangeAttr(initNode?.attrs.range);
    const indexRange = parseRangeAttr(segBase.attrs.indexRange);
    // For SegmentBase, the representation's BaseURL is a complete single-file media URL.
    const mediaStart = indexRange
      ? indexRange.end + 1
      : initSegmentByteRange
        ? initSegmentByteRange.end + 1
        : undefined;
    const segments: MediaSegmentRef[] = [
      {
        index: 0,
        url: baseUrl,
        duration: periodDuration ?? 0,
        sequenceNumber: 1,
        ...(initSegmentByteRange
          ? { initSegmentUrl: baseUrl, initSegmentByteRange }
          : {}),
        // If we know only the init/index ranges, downloading the full single-file URL
        // directly preserves complete container + sidx without guessing EOF offset.
        ...(mediaStart === undefined ? {} : {}),
        startTime: 0,
        endTime: periodDuration ?? 0,
      },
    ];
    return {
      representationId: repId,
      initSegmentUrl: initSegmentByteRange ? baseUrl : undefined,
      initSegmentByteRange,
      segments,
    };
  }

  // Direct BaseURL representation without explicit Segment* element
  if (baseUrl !== "") {
    return {
      representationId: repId,
      segments: [
        {
          index: 0,
          url: baseUrl,
          duration: periodDuration ?? 0,
          sequenceNumber: 1,
          startTime: 0,
          endTime: periodDuration ?? 0,
        },
      ],
    };
  }

  return {
    representationId: repId,
    segments: [],
    unsupportedReason: "dash_no_segment_addressing",
  };
}

export function parseDashManifest(
  manifestText: string,
  manifestUrl: string,
  maxSegments = DEFAULT_VIDEO_BUDGET.maxManifestSegments,
): ParsedDashManifest {
  const check = validateDashManifestText(manifestText);
  if (!check.valid) {
    throw new Error(check.reason ?? "invalid_dash_manifest");
  }

  const mpd = parseXmlSafe(manifestText);
  const type =
    (mpd.attrs.type ?? "static").toLowerCase() === "dynamic"
      ? "dynamic"
      : "static";
  const isLive = type === "dynamic";
  const mpdDuration = parseIso8601Duration(mpd.attrs.mediaPresentationDuration);
  const minimumUpdatePeriod = parseIso8601Duration(
    mpd.attrs.minimumUpdatePeriod,
  );
  const mpdBaseUrl = resolveBaseUrl(manifestUrl, mpd);

  const protectionSchemes = new Set<string>();
  collectProtectionSchemes(mpd, protectionSchemes);

  const variants: VideoVariant[] = [];
  const audioTracks: AudioTrack[] = [];
  const subtitleTracks: SubtitleTrack[] = [];
  const segmentsByRepId: Record<string, DashRepresentationSegments> = {};

  const periods = children(mpd, "Period");
  for (let pIndex = 0; pIndex < periods.length; pIndex++) {
    const period = periods[pIndex];
    if (!period) continue;
    const periodId = period.attrs.id ?? `period-${pIndex}`;
    const periodBaseUrl = resolveBaseUrl(mpdBaseUrl, period);
    const periodDuration =
      parseIso8601Duration(period.attrs.duration) ?? mpdDuration;
    collectProtectionSchemes(period, protectionSchemes);

    for (const set of children(period, "AdaptationSet")) {
      collectProtectionSchemes(set, protectionSchemes);
      const setBaseUrl = resolveBaseUrl(periodBaseUrl, set);
      const setMime = set.attrs.mimeType ?? "";
      const setContentType = (set.attrs.contentType ?? "").toLowerCase();
      const setLang = set.attrs.lang;
      const setCodecs = set.attrs.codecs;
      const setFrameRate = parseFrameRate(set.attrs.frameRate);

      for (const rep of children(set, "Representation")) {
        collectProtectionSchemes(rep, protectionSchemes);
        const repId =
          rep.attrs.id ??
          `${periodId}-rep-${variants.length + audioTracks.length}`;
        const repBaseUrl = resolveBaseUrl(setBaseUrl, rep);
        const mimeType = rep.attrs.mimeType || setMime || undefined;
        const codecs = rep.attrs.codecs || setCodecs || undefined;
        const bandwidth = rep.attrs.bandwidth
          ? Number.parseInt(rep.attrs.bandwidth, 10) || undefined
          : undefined;
        const width = rep.attrs.width
          ? Number.parseInt(rep.attrs.width, 10) || undefined
          : set.attrs.width
            ? Number.parseInt(set.attrs.width, 10) || undefined
            : undefined;
        const height = rep.attrs.height
          ? Number.parseInt(rep.attrs.height, 10) || undefined
          : set.attrs.height
            ? Number.parseInt(set.attrs.height, 10) || undefined
            : undefined;
        const frameRate = parseFrameRate(rep.attrs.frameRate) ?? setFrameRate;

        const isVideo =
          setContentType === "video" ||
          Boolean(mimeType?.toLowerCase().startsWith("video/")) ||
          Boolean(width && height);
        const isAudio =
          !isVideo &&
          (setContentType === "audio" ||
            Boolean(mimeType?.toLowerCase().startsWith("audio/")));
        const isSubtitle =
          !isVideo &&
          !isAudio &&
          (setContentType === "text" ||
            Boolean(mimeType?.toLowerCase().includes("vtt")) ||
            Boolean(mimeType?.toLowerCase().includes("ttml")));

        if (isSubtitle) {
          subtitleTracks.push({
            id: `dash-sub-${repId}`,
            label: setLang || repId,
            language: setLang,
            url: repBaseUrl,
            format: mimeType?.includes("ttml") ? "ttml" : "vtt",
          });
          continue;
        }

        const repSegments = buildSegmentsForRepresentation(
          repId,
          bandwidth,
          repBaseUrl,
          periodDuration,
          rep,
          set,
          period,
          maxSegments,
        );
        segmentsByRepId[repId] = repSegments;

        const estimatedBytes =
          bandwidth && periodDuration
            ? Math.round((bandwidth / 8) * periodDuration)
            : undefined;

        if (isAudio) {
          const channelNode =
            child(rep, "AudioChannelConfiguration") ??
            child(set, "AudioChannelConfiguration");
          const channels = channelNode?.attrs.value
            ? Number.parseInt(channelNode.attrs.value, 10) || undefined
            : undefined;
          const sampleRate = rep.attrs.audioSamplingRate
            ? Number.parseInt(rep.attrs.audioSamplingRate, 10) || undefined
            : undefined;
          audioTracks.push({
            id: `dash-audio-${repId}`,
            representationId: repId,
            label:
              setLang ||
              (bandwidth ? `${Math.round(bandwidth / 1000)} kbps` : repId),
            language: setLang,
            url: repSegments.segments[0]?.url ?? repBaseUrl,
            codec: codecs,
            channels,
            sampleRate,
            bitrate: bandwidth,
            mimeType,
            isDefault: audioTracks.length === 0,
            initSegmentUrl: repSegments.initSegmentUrl,
            initSegmentByteRange: repSegments.initSegmentByteRange,
          });
        } else if (isVideo) {
          variants.push({
            id: `dash-video-${repId}`,
            representationId: repId,
            adaptationSetId: set.attrs.id,
            periodId,
            label: height
              ? `${height}p`
              : bandwidth
                ? `${Math.round(bandwidth / 1000)} kbps`
                : repId,
            url: repSegments.segments[0]?.url ?? repBaseUrl,
            container: inferDashContainer(mimeType),
            mimeType,
            width,
            height,
            frameRate,
            bandwidth,
            videoCodec: codecs,
            estimatedBytes,
            isVideoOnly: true,
            initSegmentUrl: repSegments.initSegmentUrl,
            initSegmentByteRange: repSegments.initSegmentByteRange,
          });
        }
      }
    }
  }

  variants.sort((a, b) => {
    const heightDiff = (b.height ?? 0) - (a.height ?? 0);
    if (heightDiff !== 0) return heightDiff;
    return (b.bandwidth ?? 0) - (a.bandwidth ?? 0);
  });

  return {
    url: manifestUrl,
    type,
    isLive,
    ...(mpdDuration !== undefined ? { duration: mpdDuration } : {}),
    ...(minimumUpdatePeriod !== undefined ? { minimumUpdatePeriod } : {}),
    variants,
    audioTracks,
    subtitleTracks,
    contentProtectionSchemes: [...protectionSchemes],
    segmentsByRepId,
    periodCount: periods.length,
  };
}
