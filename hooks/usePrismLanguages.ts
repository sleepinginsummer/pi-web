"use client";

import { useEffect, useState } from "react";
import { takeHighlightBudget, waitForHighlight } from "@/lib/highlight-queue";
import { loadPrismLanguage } from "@/lib/prism-languages";

/**
 * 按需加载单个 Prism 语言（复用本地 `lib/prism-languages.ts` 的懒加载实现）。
 * 传入空值或 `"text"` 时不触发加载，加载完成前高亮器回退为纯文本。
 */
export function usePrismLanguages(language?: string | false | null): boolean {
  const target = typeof language === "string" && language && language !== "text" ? language : null;
  const [readyLang, setReadyLang] = useState<string | null>(null);

  useEffect(() => {
    if (!target) return;
    let active = true;
    loadPrismLanguage(target).then(
      (ok) => {
        if (active && ok) setReadyLang(target);
      },
      () => {
        /* 加载失败时保持纯文本，下次挂载可重试 */
      },
    );
    return () => { active = false; };
  }, [target]);

  return Boolean(target && readyLang === target);
}

/** Share the per-task Prism budget between fences and tool cards. */
export function useHighlightTurn(language: string, chars: number): boolean {
  const ready = usePrismLanguages(language);
  const [granted, setGranted] = useState(false);
  useEffect(() => {
    if (!ready || granted) return;
    if (takeHighlightBudget(chars)) setGranted(true);
    else return waitForHighlight(() => setGranted(true));
  }, [chars, granted, ready]);
  return ready && granted;
}
