"use client";
import { useRouter } from "next/navigation";
import { useEffect } from "react";

// a hash with a stray "%" isn't valid escaping, its raw text is the id then
const idOf = (hash: string) => {
  try {
    return decodeURIComponent(hash.slice(1));
  } catch {
    return hash.slice(1);
  }
};

/**
 * The ported designs use plain <a href> links. A full page load drops the in-memory Rings keys (they never touch
 * storage), so same-site clicks get routed client-side here. Nothing visual. /api/ links (a sign-in that goes on to
 * another site) are left to the browser.
 */
export function ClientLinks() {
  const router = useRouter();
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.("a");
      if (!a || (a.target && a.target !== "_self") || a.hasAttribute("download")) return;
      const href = a.getAttribute("href");
      if (!href || href.startsWith("#") || href.startsWith("mailto:")) return;
      const url = new URL(href, window.location.href);
      if (url.origin !== window.location.origin || url.pathname.startsWith("/api/")) return;
      e.preventDefault();
      if (url.pathname === window.location.pathname && url.hash) return void (url.hash === window.location.hash ? document.getElementById(idOf(url.hash))?.scrollIntoView() : (window.location.hash = url.hash));
      router.push(url.pathname + url.search + url.hash);
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, [router]);
  return null;
}
