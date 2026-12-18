import { useEffect, useLayoutEffect, useRef } from "react";
import { useMediaQuery } from "../../hooks/useMediaQuery";

export function useNewsMobile() {
  const narrow = useMediaQuery("(max-width: 768px)");
  const landscape = useMediaQuery("(orientation: landscape) and (max-height: 560px) and (max-width: 980px)");
  return narrow || landscape;
}

/** Snapshot before Sheet focuses its contents, restore after it returns focus to the reader. */
export function useReadingScroll(stock: string, covered: boolean) {
  const reader = useRef<HTMLDivElement>(null);
  const saved = useRef<{ stock: string; top: number } | null>(null);
  useLayoutEffect(() => {
    if (covered && reader.current) saved.current = { stock, top: reader.current.scrollTop };
  }, [covered, stock]);
  useEffect(() => {
    if (covered || !saved.current) return;
    if (reader.current && saved.current.stock === stock) reader.current.scrollTop = saved.current.top;
    saved.current = null;
  }, [covered, stock]);
  return reader;
}
