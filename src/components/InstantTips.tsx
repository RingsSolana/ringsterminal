"use client";
// hover tips that show at once: an element's title goes into our own box instead of the browser's slow tooltip.
// mounted by the curve layout
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

type Tip = { text: string; top?: number; bottom?: number; left: number };

const BOX: React.CSSProperties = {
  position: "fixed",
  zIndex: 60,
  pointerEvents: "none",
  transform: "translateX(-50%)",
  maxWidth: 280,
  padding: "10px 12px",
  background: "var(--sheet, #161616)",
  border: "1px solid var(--rule, #2A2A2A)",
  borderRadius: 4,
  boxShadow: "0 6px 24px rgba(0,0,0,0.5)",
  fontSize: 12,
  lineHeight: 1.45,
  color: "var(--bone, #F3F1EC)",
};

export default function InstantTips() {
  const [tip, setTip] = useState<Tip | null>(null);
  useEffect(() => {
    let el: HTMLElement | null = null;
    const hide = () => {
      if (el) {
        const t = el.getAttribute("data-tip");
        if (t !== null && !el.hasAttribute("title")) el.setAttribute("title", t);
        el.removeAttribute("data-tip");
        el = null;
      }
      setTip(null);
    };
    const over = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const t = (e.target as Element | null)?.closest?.("[title]") as HTMLElement | null;
      if (!t || t === el) return;
      hide();
      const text = t.getAttribute("title") ?? "";
      if (!text.trim()) return;
      // otherwise the native tip shows too, so the title waits in data-tip untill the pointer leaves
      t.setAttribute("data-tip", text);
      t.removeAttribute("title");
      el = t;
      const b = t.getBoundingClientRect();
      const left = Math.min(Math.max(b.left + b.width / 2, 150), window.innerWidth - 150);
      setTip(b.bottom + 170 > window.innerHeight ? { text, bottom: window.innerHeight - b.top + 6, left } : { text, top: b.bottom + 6, left });
    };
    const out = (e: PointerEvent) => {
      if (el && !el.contains(e.relatedTarget as Node | null)) hide();
    };
    document.addEventListener("pointerover", over);
    document.addEventListener("pointerout", out);
    window.addEventListener("scroll", hide, { passive: true, capture: true });
    window.addEventListener("resize", hide);
    return () => {
      document.removeEventListener("pointerover", over);
      document.removeEventListener("pointerout", out);
      window.removeEventListener("scroll", hide, { capture: true });
      window.removeEventListener("resize", hide);
      hide();
    };
  }, []);
  if (!tip || typeof document === "undefined") return null;
  return createPortal(
    <div role="tooltip" style={{ ...BOX, top: tip.top, bottom: tip.bottom, left: tip.left }}>
      {tip.text}
    </div>,
    document.body,
  );
}
