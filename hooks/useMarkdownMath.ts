"use client";

import { useEffect, useState } from "react";
import { hasMarkdownMath, loadMarkdownMath } from "@/lib/markdown-math";

let stylesLoading: Promise<unknown> | undefined;

/** 普通正文不请求公式引擎和字体样式；加载完成后重新渲染已有公式。 */
export function useMarkdownMath(source: string): boolean {
  const needed = hasMarkdownMath(source);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!needed) return;
    let current = true;
    stylesLoading ??= import("katex/dist/katex.min.css").catch((error) => {
      stylesLoading = undefined;
      throw error;
    });
    Promise.all([loadMarkdownMath(), stylesLoading]).then(() => {
      if (current) setReady(true);
    }).catch((error) => console.error("[pi-web] 加载数学公式资源失败", error));
    return () => { current = false; };
  }, [needed]);
  return needed && ready;
}
