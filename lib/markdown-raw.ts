import type { Root } from "hast";
import type { Plugin } from "unified";

type RawPlugin = typeof import("rehype-raw")["default"];
let rawPlugin: RawPlugin | undefined;
let loading: Promise<void> | undefined;

export function hasMarkdownHtml(source: string): boolean {
  // 实体由 Markdown 自己解码；原样标签、注释和自动链接均含 <，保守加载即可。
  return source.includes("<");
}

export function loadMarkdownHtml(): Promise<void> {
  if (rawPlugin) return Promise.resolve();
  loading ??= import("rehype-raw").then((module) => { rawPlugin = module.default; }).catch((error) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

/** sanitize 始终在此插件之后执行，资源尚未加载时原样节点不会绕过过滤。 */
export const rehypeLazyRaw: Plugin<[], Root> = () => (tree, file) => rawPlugin?.()(tree, file) ?? tree;
