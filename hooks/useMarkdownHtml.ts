"use client";

import { useEffect, useState } from "react";
import { hasMarkdownHtml, loadMarkdownHtml } from "@/lib/markdown-raw";

/** 无原样 HTML 的正文不下载 parse5；加载完成只使现有渲染失效一次。 */
export function useMarkdownHtml(source: string): boolean {
  const needed = hasMarkdownHtml(source);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!needed) return;
    let current = true;
    loadMarkdownHtml().then(() => {
      if (current) setReady(true);
    }).catch((error) => console.error("[pi-web] 加载 Markdown HTML 解析器失败", error));
    return () => { current = false; };
  }, [needed]);
  return needed && ready;
}
