import { useEffect, useState } from "react";
import {
  type MotionThumbnail,
  motionThumbnailBudget,
} from "../../lib/assets/motion-thumbnail";

/** One selected SVG may share the existing per-view playback budget.
 * The static poster remains available while the view is hidden or paused. */
export function useSvgDetailMotion(motion: MotionThumbnail | null) {
  const [current, setCurrent] = useState<{
    motion: MotionThumbnail;
    url: string;
  } | null>(null);

  useEffect(() => {
    if (!motion) return;
    const release = motionThumbnailBudget.retain(motion.blob.size);
    if (!release) return;
    const preference = matchMedia("(prefers-reduced-motion: reduce)");
    let stop: (() => void) | undefined;
    let url = "";
    const pause = () => {
      if (url) URL.revokeObjectURL(url);
      url = "";
      stop?.();
      stop = undefined;
      setCurrent(null);
    };
    const update = () => {
      if (document.hidden || preference.matches) {
        pause();
      } else if (!stop) {
        stop = motionThumbnailBudget.play(motion.framePixels, () => {
          url = URL.createObjectURL(motion.blob);
          setCurrent({ motion, url });
        });
      }
    };
    update();
    document.addEventListener("visibilitychange", update);
    preference.addEventListener("change", update);
    return () => {
      document.removeEventListener("visibilitychange", update);
      preference.removeEventListener("change", update);
      pause();
      release();
    };
  }, [motion]);

  return current?.motion === motion ? current.url : null;
}
