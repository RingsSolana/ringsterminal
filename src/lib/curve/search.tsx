"use client";
// The terminal's search window (design/RingsCurveDeskSearch.tsx, its data from adapters/useCurveSearch.ts). One for all
// of the terminal's pages, opened with "/" or a page's search field.
import { createContext, useCallback, useContext, useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import RingsCurveDeskSearch from "@/design/RingsCurveDeskSearch";
import { useCurveSearch } from "@/lib/adapters/useCurveSearch";

const Ctx = createContext<(() => void) | undefined>(undefined);

// undefined where there's no search window
export const useOpenSearch = () => useContext(Ctx);

export function CurveSearch({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const onOpen = useCallback(() => setOpen(true), []);
  const onClose = useCallback(() => setOpen(false), []);
  // closes on navigation too, so the back button closes it
  const path = usePathname();
  useEffect(onClose, [path, onClose]);
  return (
    <Ctx.Provider value={onOpen}>
      {children}
      <SearchWindow open={open} onOpen={onOpen} onClose={onClose} />
    </Ctx.Provider>
  );
}

function SearchWindow({ open, onOpen, onClose }: { open: boolean; onOpen: () => void; onClose: () => void }) {
  const router = useRouter();
  // links route in-app instead of a full page load, so the ring stays open
  const go = (e: MouseEvent) => {
    const href = (e.target as Element).closest?.("a[href]")?.getAttribute("href");
    if (!href?.startsWith("/") || e.defaultPrevented || e.button || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    onClose();
    router.push(href);
  };
  return (
    <div onClick={go}>
      <RingsCurveDeskSearch open={open} onOpen={onOpen} onClose={onClose} {...useCurveSearch(open, onClose)} />
    </div>
  );
}
