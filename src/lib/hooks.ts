"use client";
import { useEffect, useRef, useState } from "react";

// runs fn now, then again `ms` after each run finishes, while mounted (and enabled)
export function usePoll(fn: () => Promise<void> | void, ms: number, deps: unknown[], enabled = true) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        await ref.current();
      } catch (e) {
        console.error(e);
      }
      if (live) timer = setTimeout(tick, ms);
    };
    void tick();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [enabled, ms, ...deps]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** True while the page is visible and was used (pointer, keys, wheel, touch) in the last `ms`. */
export function useInUse(ms: number) {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let last = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      clearTimeout(timer);
      const left = last + ms - Date.now();
      const v = document.visibilityState === "visible" && left > 0;
      setOn(v);
      if (v) timer = setTimeout(check, left);
    };
    // re-checks at most once a second while in use, the timer picks up the latest use when it fires anyway
    const used = () => {
      const quiet = Date.now() - last;
      last = Date.now();
      if (quiet > 1_000) check();
    };
    const events = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;
    for (const e of events) window.addEventListener(e, used, { passive: true });
    document.addEventListener("visibilitychange", check);
    check();
    return () => {
      clearTimeout(timer);
      for (const e of events) window.removeEventListener(e, used);
      document.removeEventListener("visibilitychange", check);
    };
  }, [ms]);
  return on;
}
