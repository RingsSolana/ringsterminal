"use client";
// <ul> that shows ten rows and scrolls after that. measured, so the 10th row is shown whole at any width. capped at
// 85svh b/c ten of the taller phone rows don't fit on screen
import { useLayoutEffect, useRef, type ComponentProps } from "react";
import css from "./Listing.module.css";

const ROWS = 10;

function fit(ul: HTMLUListElement) {
  const first = ul.children[0], tenth = ul.children[ROWS - 1];
  // minus the 10th row's own border, the section's border comes right after it
  const tall = ul.children.length > ROWS ? tenth.getBoundingClientRect().bottom - first.getBoundingClientRect().top - 1 + ul.clientTop : 0;
  ul.style.maxHeight = tall ? `min(${tall}px, 85svh)` : "";
  ul.style.setProperty("--bar", `${ul.offsetWidth - ul.clientWidth}px`);
}

export function Listing({ className, ...rest }: ComponentProps<"ul">) {
  const ref = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => fit(ref.current!));
  useLayoutEffect(() => {
    const ul = ref.current!;
    const seen = new ResizeObserver(() => fit(ul));
    seen.observe(ul);
    return () => seen.disconnect();
  }, []);
  return <ul {...rest} ref={ref} className={`${className} ${css.box}`} />;
}
