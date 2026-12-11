"use client";

import { createContext, useContext, useEffect, useRef, type RefObject } from "react";

export interface ProcessStepRequest { id: string; revision: number }
export const ProcessStepNavigation = createContext<ProcessStepRequest | null>(null);

/** 过程区先挂载卡片，再由卡片自己的展开入口接管；同一节点再次点击也能重新定位。 */
export function useProcessStepTarget(ref: RefObject<HTMLDivElement | null>, id: string | undefined, open: () => void): boolean {
  const request = useContext(ProcessStepNavigation);
  const openRef = useRef(open);
  openRef.current = open;
  const selected = Boolean(id && request?.id === id);
  useEffect(() => {
    if (!selected) return;
    openRef.current();
    const frame = requestAnimationFrame(() => {
      const node = ref.current;
      if (!node) return;
      node.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
      node.scrollIntoView({ block: "center", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
    });
    return () => cancelAnimationFrame(frame);
  }, [request, selected, ref]);
  return selected;
}
