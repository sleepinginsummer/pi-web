import type { Root } from "hast";
import type { Plugin } from "unified";

type KatexPlugin = typeof import("rehype-katex")["default"];
let katexPlugin: KatexPlugin | undefined;
let loading: Promise<void> | undefined;

/** 只做保守检测：允许多加载，不漏掉数学围栏或 HTML 数学节点。 */
export function hasMarkdownMath(source: string): boolean {
  return source.includes("$") || /(?:`{3,}|~{3,})[ \t]*math(?:\s|$)/.test(source)
    || /(?:language-math|math-inline|math-display)/.test(source);
}

export function loadMarkdownMath(): Promise<void> {
  if (katexPlugin) return Promise.resolve();
  loading ??= import("rehype-katex").then((module) => { katexPlugin = module.default; }).catch((error) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

/** 插件数组身份保持稳定；资源就绪后由调用方重新投影正文。 */
export const rehypeLazyKatex: Plugin<[Parameters<KatexPlugin>[0]?], Root> = (options) => (tree, file) => {
  katexPlugin?.(options)(tree, file);
};
