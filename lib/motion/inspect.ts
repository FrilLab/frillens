import type {
  MotionAnimation,
  MotionKeyframe,
  MotionKind,
  MotionSnapshot,
  MotionTransition,
} from "../../types/motion";

const MAX_ANIMATIONS = 40;
const MAX_TRANSITIONS = 40;
const MAX_KEYFRAMES = 20;
const MAX_KEYFRAME_PROPS = 20;

const SAFE_KEYFRAME_PROPS = new Set([
  "opacity",
  "transform",
  "translate",
  "rotate",
  "scale",
  "color",
  "background-color",
  "border-color",
  "width",
  "height",
  "top",
  "right",
  "bottom",
  "left",
  "margin",
  "padding",
  "border-radius",
  "box-shadow",
  "filter",
  "clip-path",
  "offset-distance",
  "stroke-dashoffset",
]);

function buildMotionScan(scope: "selected" | "document"): string {
  return String.raw`(() => {
  const scope = ${JSON.stringify(scope)};
  const allowedProps = ${JSON.stringify([...SAFE_KEYFRAME_PROPS])};
  const propSet = new Set(allowedProps);
  const safeStr = (v, max = 120) => {
    const s = String(v ?? "").trim();
    if (!s || s.length > max || /url\s*\(|attr\s*\(|data:|javascript:|[\\;{}<>]/i.test(s)) return "";
    return s;
  };
  const toKebab = (name) => name.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
  const parseTimeList = (val) =>
    String(val || "0s").split(",").map((s) => {
      const t = s.trim();
      if (t.endsWith("ms")) return Number.parseFloat(t) || 0;
      if (t.endsWith("s")) return (Number.parseFloat(t) || 0) * 1000;
      return 0;
    });
  const splitTimingList = (val) => {
    const parts = [];
    let depth = 0;
    let start = 0;
    const str = String(val || "");
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (ch === "(") depth++;
      else if (ch === ")" && depth > 0) depth--;
      else if (ch === "," && depth === 0) {
        parts.push(str.slice(start, i).trim());
        start = i + 1;
      }
    }
    if (start < str.length) parts.push(str.slice(start).trim());
    return parts;
  };

  let rootElement = null;
  if (scope === "selected") {
    const el = typeof $0 === "undefined" ? null : $0;
    if (!(el instanceof Element) || el.ownerDocument !== document || el.getRootNode() !== document) {
      return { unavailable: true };
    }
    rootElement = el;
  }

  let inaccessibleKeyframes = 0;
  const cssKeyframes = new Map();
  const visitRules = (list, depth) => {
    if (depth > 5) return;
    for (const rule of list) {
      if (rule instanceof CSSKeyframesRule && !cssKeyframes.has(rule.name)) {
        const frames = [];
        for (const kf of Array.from(rule.cssRules).slice(0, 20)) {
          if (!(kf instanceof CSSKeyframeRule)) continue;
          const props = {};
          for (let i = 0; i < kf.style.length && Object.keys(props).length < 20; i++) {
            const p = kf.style[i];
            if (!p || !propSet.has(p)) continue;
            const v = safeStr(kf.style.getPropertyValue(p), 200);
            if (v) props[p] = v;
          }
          const rawOff = kf.keyText.split(",")[0]?.trim() || "";
          const offset = rawOff === "from" ? 0 : rawOff === "to" ? 1 :
            rawOff.endsWith("%") ? Number.parseFloat(rawOff) / 100 : null;
          frames.push({
            offset: Number.isFinite(offset) ? offset : null,
            easing: safeStr(kf.style.animationTimingFunction || "ease", 64) || "ease",
            properties: props,
          });
        }
        cssKeyframes.set(rule.name, frames);
      } else if (rule instanceof CSSMediaRule && matchMedia(rule.conditionText).matches) {
        visitRules(rule.cssRules, depth + 1);
      } else if (rule instanceof CSSSupportsRule && CSS.supports(rule.conditionText)) {
        visitRules(rule.cssRules, depth + 1);
      }
    }
  };
  for (const sheet of Array.from(document.styleSheets).slice(0, 100)) {
    try {
      if (!sheet.disabled && (!sheet.media.mediaText || matchMedia(sheet.media.mediaText).matches)) {
        visitRules(sheet.cssRules, 0);
      }
    } catch { inaccessibleKeyframes += 1; }
  }

  const rawAnimations = scope === "selected" && rootElement
    ? (typeof rootElement.getAnimations === "function" ? rootElement.getAnimations({ subtree: true }) : [])
    : (typeof document.getAnimations === "function" ? document.getAnimations() : []);

  const animations = [];
  for (let i = 0; i < rawAnimations.length && animations.length < 40; i++) {
    const anim = rawAnimations[i];
    const effect = anim.effect;
    const timing = effect && typeof effect.getComputedTiming === "function" ? effect.getComputedTiming() : null;
    const target = effect && "target" in effect ? effect.target : null;
    const targetTag = target instanceof Element ? target.localName : "unknown";
    let kind = "waapi";
    let name = safeStr(anim.id, 64) || ("waapi-" + (i + 1));
    if (typeof CSSAnimation !== "undefined" && anim instanceof CSSAnimation) {
      kind = "css-animation";
      name = safeStr(anim.animationName, 80) || name;
    } else if (typeof CSSTransition !== "undefined" && anim instanceof CSSTransition) {
      kind = "css-transition";
      name = safeStr(anim.transitionProperty, 80) || name;
    }

    const rawFrames = effect && typeof effect.getKeyframes === "function" ? effect.getKeyframes().slice(0, 20) : [];
    let keyframes = [];
    for (const kf of rawFrames) {
      const props = {};
      for (const [k, v] of Object.entries(kf)) {
        if (k === "offset" || k === "computedOffset" || k === "easing" || k === "composite") continue;
        const kebab = toKebab(k);
        if (!propSet.has(kebab)) continue;
        const sv = safeStr(v, 200);
        if (sv && Object.keys(props).length < 20) props[kebab] = sv;
      }
      const off = typeof kf.computedOffset === "number" ? kf.computedOffset
        : (typeof kf.offset === "number" ? kf.offset : null);
      keyframes.push({
        offset: off !== null && Number.isFinite(off) ? off : null,
        easing: safeStr(kf.easing || "linear", 64) || "linear",
        properties: props,
      });
    }
    if (keyframes.length === 0 && kind === "css-animation" && cssKeyframes.has(name)) {
      keyframes = cssKeyframes.get(name);
    }

    const duration = timing && typeof timing.duration === "number" && Number.isFinite(timing.duration) ? timing.duration : 0;
    const delay = timing && typeof timing.delay === "number" && Number.isFinite(timing.delay) ? timing.delay : 0;
    const iterations = timing && timing.iterations === Infinity ? "infinite"
      : (timing && typeof timing.iterations === "number" && Number.isFinite(timing.iterations) ? timing.iterations : 1);
    const currentTime = typeof anim.currentTime === "number" && Number.isFinite(anim.currentTime) ? anim.currentTime : null;
    const progress = timing && typeof timing.progress === "number" && Number.isFinite(timing.progress) ? timing.progress : null;

    animations.push({
      id: safeStr(anim.id, 64) || ("anim-" + (i + 1)),
      name,
      kind,
      targetTag,
      playState: safeStr(anim.playState, 24) || "idle",
      durationMs: Math.max(0, duration),
      delayMs: delay,
      iterations,
      direction: safeStr(timing?.direction || "normal", 24) || "normal",
      fillMode: safeStr(timing?.fill || "none", 24) || "none",
      easing: safeStr(timing?.easing || "linear", 64) || "linear",
      currentTimeMs: currentTime,
      progress,
      keyframes,
    });
  }

  const transitions = [];
  const inspectTransitions = (el) => {
    const cs = getComputedStyle(el);
    const props = String(cs.transitionProperty || "").split(",").map((s) => s.trim()).filter((s) => s && s !== "none");
    if (props.length === 0) return;
    const durs = parseTimeList(cs.transitionDuration);
    const dels = parseTimeList(cs.transitionDelay);
    const easings = splitTimingList(cs.transitionTimingFunction);
    for (let idx = 0; idx < props.length && transitions.length < 40; idx++) {
      const dur = durs[idx % durs.length] ?? 0;
      const del = dels[idx % dels.length] ?? 0;
      if (dur <= 0 && del === 0) continue;
      const prop = safeStr(props[idx], 64);
      if (!prop) continue;
      transitions.push({
        targetTag: el.localName,
        property: prop,
        durationMs: Math.max(0, dur),
        delayMs: del,
        easing: safeStr(easings[idx % easings.length] || "ease", 64) || "ease",
      });
    }
  };

  if (scope === "selected" && rootElement) {
    inspectTransitions(rootElement);
  } else if (document.documentElement) {
    const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ELEMENT);
    let node = walker.currentNode;
    for (let count = 0; node && count < 3000 && transitions.length < 40; count++, node = walker.nextNode()) {
      if (node instanceof Element) inspectTransitions(node);
    }
  }

  return {
    scope,
    reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
    inaccessibleKeyframes,
    animations,
    transitions,
  };
})()`;
}

export const MOTION_SCAN_SELECTED = buildMotionScan("selected");
export const MOTION_SCAN_DOCUMENT = buildMotionScan("document");

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function safeToken(value: unknown, fallback: string, max = 80): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > max ||
    /url\s*\(|attr\s*\(|data:|javascript:|[\\;{}<>]/i.test(trimmed)
  ) {
    return fallback;
  }
  return trimmed;
}

function finiteNumber(
  value: unknown,
  min = 0,
  max = 86_400_000,
): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < min || value > max) return null;
  return Math.round(value * 100) / 100;
}

function parseKeyframe(raw: unknown): MotionKeyframe | null {
  const input = record(raw);
  const offset =
    input.offset === null || input.offset === undefined
      ? null
      : finiteNumber(input.offset, 0, 1);
  const easing = safeToken(input.easing, "linear", 64);
  const rawProps = record(input.properties);
  const properties: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawProps)) {
    if (Object.keys(properties).length >= MAX_KEYFRAME_PROPS) break;
    if (!SAFE_KEYFRAME_PROPS.has(k)) continue;
    const sv = safeToken(v, "", 200);
    if (sv) properties[k] = sv;
  }
  return { offset, easing, properties };
}

function parseAnimation(raw: unknown, index: number): MotionAnimation | null {
  const input = record(raw);
  const kind: MotionKind =
    input.kind === "css-animation" ||
    input.kind === "css-transition" ||
    input.kind === "waapi"
      ? input.kind
      : "waapi";
  const targetTag =
    typeof input.targetTag === "string" &&
    /^[a-z][a-z0-9-]{0,63}$/.test(input.targetTag)
      ? input.targetTag
      : "element";
  const iterations =
    input.iterations === "infinite"
      ? "infinite"
      : (finiteNumber(input.iterations, 0, 100_000) ?? 1);
  const keyframes = Array.isArray(input.keyframes)
    ? input.keyframes
        .slice(0, MAX_KEYFRAMES)
        .map(parseKeyframe)
        .filter((k): k is MotionKeyframe => k !== null)
    : [];

  return {
    id: safeToken(input.id, `anim-${index + 1}`, 64),
    name: safeToken(input.name, `animation-${index + 1}`, 80),
    kind,
    targetTag,
    playState: safeToken(input.playState, "idle", 24),
    durationMs: finiteNumber(input.durationMs, 0, 86_400_000) ?? 0,
    delayMs: finiteNumber(input.delayMs, -86_400_000, 86_400_000) ?? 0,
    iterations,
    direction: safeToken(input.direction, "normal", 24),
    fillMode: safeToken(input.fillMode, "none", 24),
    easing: safeToken(input.easing, "linear", 64),
    currentTimeMs: finiteNumber(input.currentTimeMs, -86_400_000, 86_400_000),
    progress: finiteNumber(input.progress, 0, 1),
    keyframes,
  };
}

function parseTransition(raw: unknown): MotionTransition | null {
  const input = record(raw);
  const property = safeToken(input.property, "", 64);
  if (!property) return null;
  const targetTag =
    typeof input.targetTag === "string" &&
    /^[a-z][a-z0-9-]{0,63}$/.test(input.targetTag)
      ? input.targetTag
      : "element";
  return {
    targetTag,
    property,
    durationMs: finiteNumber(input.durationMs, 0, 86_400_000) ?? 0,
    delayMs: finiteNumber(input.delayMs, -86_400_000, 86_400_000) ?? 0,
    easing: safeToken(input.easing, "ease", 64),
  };
}

export function parseMotionSnapshot(value: unknown): MotionSnapshot | null {
  const input = record(value);
  if (input.unavailable === true) return null;
  if (input.scope !== "selected" && input.scope !== "document") return null;

  const animations = Array.isArray(input.animations)
    ? input.animations
        .slice(0, MAX_ANIMATIONS)
        .map(parseAnimation)
        .filter((a): a is MotionAnimation => a !== null)
    : [];

  const transitions = Array.isArray(input.transitions)
    ? input.transitions
        .slice(0, MAX_TRANSITIONS)
        .map(parseTransition)
        .filter((t): t is MotionTransition => t !== null)
    : [];

  return {
    scope: input.scope,
    reducedMotion: input.reducedMotion === true,
    inaccessibleKeyframes: Math.min(
      100,
      Math.max(
        0,
        Math.trunc(finiteNumber(input.inaccessibleKeyframes, 0, 100) ?? 0),
      ),
    ),
    animations,
    transitions,
  };
}

const NAMED_EASINGS: Record<string, [number, number, number, number]> = {
  linear: [0, 0, 1, 1],
  ease: [0.25, 0.1, 0.25, 1],
  "ease-in": [0.42, 0, 1, 1],
  "ease-out": [0, 0, 0.58, 1],
  "ease-in-out": [0.42, 0, 0.58, 1],
};

export function parseCubicBezier(
  easing: string,
): [number, number, number, number] | null {
  const key = easing.trim().toLowerCase();
  if (Object.hasOwn(NAMED_EASINGS, key)) {
    return NAMED_EASINGS[key] ?? null;
  }
  const match =
    /^cubic-bezier\(\s*([+-]?\d*\.?\d+)\s*,\s*([+-]?\d*\.?\d+)\s*,\s*([+-]?\d*\.?\d+)\s*,\s*([+-]?\d*\.?\d+)\s*\)$/i.exec(
      key,
    );
  if (!match) return null;
  const nums = [
    Number.parseFloat(match[1] ?? ""),
    Number.parseFloat(match[2] ?? ""),
    Number.parseFloat(match[3] ?? ""),
    Number.parseFloat(match[4] ?? ""),
  ] as [number, number, number, number];
  if (nums.some((n) => !Number.isFinite(n))) return null;
  if (nums[0] < 0 || nums[0] > 1 || nums[2] < 0 || nums[2] > 1) return null;
  return nums;
}

export function reconstructMotionCss(animation: MotionAnimation): string {
  const safeName =
    animation.name.replace(/[^a-zA-Z0-9_-]/g, "-") || "inspected-motion";
  const lines: string[] = [
    "/* Reconstructed CSS from observed animation timing (not original source) */",
  ];
  if (animation.keyframes.length > 0) {
    lines.push(`@keyframes ${safeName} {`);
    for (const frame of animation.keyframes) {
      const pct =
        frame.offset === null
          ? "0%"
          : `${Math.round(frame.offset * 1000) / 10}%`;
      lines.push(`  ${pct} {`);
      for (const [prop, val] of Object.entries(frame.properties)) {
        lines.push(`    ${prop}: ${val};`);
      }
      lines.push("  }");
    }
    lines.push("}");
    lines.push("");
  }
  if (animation.kind === "css-transition") {
    lines.push(".inspected-motion-target {");
    lines.push(`  transition-property: ${animation.name};`);
    lines.push(`  transition-duration: ${animation.durationMs}ms;`);
    lines.push(`  transition-delay: ${animation.delayMs}ms;`);
    lines.push(`  transition-timing-function: ${animation.easing};`);
    lines.push("}");
  } else {
    lines.push(".inspected-motion-target {");
    lines.push(`  animation-name: ${safeName};`);
    lines.push(`  animation-duration: ${animation.durationMs}ms;`);
    lines.push(`  animation-delay: ${animation.delayMs}ms;`);
    lines.push(`  animation-iteration-count: ${animation.iterations};`);
    lines.push(`  animation-direction: ${animation.direction};`);
    lines.push(`  animation-fill-mode: ${animation.fillMode};`);
    lines.push(`  animation-timing-function: ${animation.easing};`);
    lines.push("}");
  }
  return lines.join("\n");
}
