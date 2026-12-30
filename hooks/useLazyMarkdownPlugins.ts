"use client";

import { useMemo, useState } from "react";
import type { Options } from "react-markdown";
import { rehypeMath, rehypeRawHtml } from "@/lib/markdown";

/**
 * `plugins` for one ReactMarkdown, which renders again once KaTeX or the HTML parser has loaded for
 * something it shows. Markdown that needs neither never loads them or renders twice.
 */
export function useLazyMarkdownPlugins(plugins: Options["rehypePlugins"]): Options["rehypePlugins"] {
  // Both callbacks can belong to the same render. Keep each completion even
  // when React batches them, and ignore duplicate callbacks from a reparse.
  const [ready, setReady] = useState({ math: false, html: false });
  return useMemo(() => {
    const loaded = (key: keyof typeof ready) => () => {
      setReady((previous) => previous[key] ? previous : { ...previous, [key]: true });
    };
    return plugins?.map((plugin) => {
      if (plugin === rehypeMath && !ready.math) return [rehypeMath, { onLoaded: loaded("math") }];
      if (plugin === rehypeRawHtml && !ready.html) return [rehypeRawHtml, { onLoaded: loaded("html") }];
      return plugin;
    });
  }, [ready, plugins]);
}
