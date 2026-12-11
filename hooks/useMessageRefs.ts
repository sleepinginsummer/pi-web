"use client";

import { useRef, type RefObject } from "react";

/**
 * 每条已渲染消息一个 DOM 引用，供大纲定位使用。
 *
 * 放在 hooks 而不是 `components/ChatMinimap.tsx`：懒加载的大纲组件本身不该
 * 被打进首屏，而这个 hook 每个会话都要用（`from "@/components/ChatMinimap"`
 * 会把整个组件模块一起拉进来）。
 */
export function useMessageRefs(count: number): RefObject<(HTMLDivElement | null)[]> {
  const refs = useRef<(HTMLDivElement | null)[]>([]);
  refs.current = Array(count).fill(null).map((_, i) => refs.current[i] ?? null);
  return refs;
}
