import type { Element as HastElement, Root as HastRoot } from "hast";
import type RehypeKatex from "rehype-katex";

export function hasMarkdownMath(source: string): boolean {
  return source.includes("$") || /(?:`{3,}|~{3,})[ \t]*math(?:\s|$)/.test(source)
    || /(?:language-math|math-inline|math-display)/.test(source);
}

// KaTeX is almost a tenth of the page's JavaScript and most chats hold no formula, so it loads when the
// first one is rendered. react-markdown runs its plugins synchronously: until KaTeX is there a
// formula shows its LaTeX, and `onLoaded` tells the component to render again
// (hooks/useLazyMarkdownPlugins.ts).
type RenderMath = ReturnType<typeof RehypeKatex>;

let renderMath: RenderMath | null = null;
let loading: Promise<void> | null = null;

/** Loads KaTeX once; a failed chunk load may be retried. */
export function loadKatex(): Promise<void> {
  loading ??= Promise.all([
    import("rehype-katex"),
    typeof document === "undefined" ? undefined : import("katex/dist/katex.min.css"),
  ]).then(
    ([katex]) => {
      // The plugin sets `throwOnError` itself: a formula KaTeX rejects shows as its error text.
      renderMath = katex.default({ strict: false });
    },
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
}

// The classes rehype-katex renders: remark-math's two, and a ```math fence's.
const MATH_CLASSES = ["language-math", "math-display", "math-inline"];

function isMath(element: HastElement): boolean {
  const classes = element.properties.className;
  return Array.isArray(classes) && MATH_CLASSES.some((name) => classes.includes(name));
}

/** Puts each formula's LaTeX in its place as plain text; false when the tree has none. */
function showMathSource(parent: HastRoot | HastElement): boolean {
  let found = false;
  parent.children.forEach((child, index) => {
    if (child.type !== "element") return;
    const only = child.tagName === "pre" && child.children.length === 1 ? child.children[0] : null;
    const math = only?.type === "element" && isMath(only) ? only : isMath(child) ? child : null;
    if (!math) {
      found = showMathSource(child) || found;
      return;
    }
    found = true;
    parent.children[index] = { type: "element", tagName: "span", properties: { dir: "ltr" }, children: math.children };
  });
  return found;
}

/** rehype-katex, once it is loaded. */
export function rehypeMath({ onLoaded }: { onLoaded?: () => void } = {}) {
  return (tree: HastRoot, file: Parameters<RenderMath>[1]): void => {
    if (renderMath) {
      renderMath(tree, file);
      return;
    }
    if (!showMathSource(tree)) return;
    loadKatex().then(onLoaded, () => { /* Stays LaTeX; the next render with a formula retries. */ });
  };
}

export { loadKatex as loadMarkdownMath };
