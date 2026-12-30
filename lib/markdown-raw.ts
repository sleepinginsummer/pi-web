import type { Element as HastElement, Root as HastRoot, RootContent as HastContent } from "hast";
import type RehypeRaw from "rehype-raw";

export function hasMarkdownHtml(source: string): boolean {
  // 实体由 Markdown 自己解码；原样标签、注释和自动链接均含 <，保守加载即可。
  return source.includes("<");
}

// The HTML parser (parse5) is a twelfth of the page's JavaScript and few replies hold HTML, so it
// loads as KaTeX does. Markdown without any has nothing to parse and skips it for good.
type ParseHtml = ReturnType<typeof RehypeRaw>;

let parseHtml: ParseHtml | null = null;
let loadingHtmlParser: Promise<void> | null = null;

/** Loads the HTML parser once; a failed chunk load may be retried. */
export function loadHtmlParser(): Promise<void> {
  loadingHtmlParser ??= import("rehype-raw").then(
    (raw) => {
      parseHtml = raw.default();
    },
    (error: unknown) => {
      loadingHtmlParser = null;
      throw error;
    },
  );
  return loadingHtmlParser;
}

type RawNode = { type: "raw"; value: string };

/** Calls `visit` for each raw HTML node until it returns true. */
function someRawHtml(parent: HastRoot | HastElement, visit: (node: RawNode, siblings: HastContent[], index: number) => boolean): boolean {
  return parent.children.some((child, index) => {
    const node = child as HastContent | RawNode;
    if (node.type === "raw") return visit(node, parent.children as HastContent[], index);
    return node.type === "element" && someRawHtml(node, visit);
  });
}

/**
 * hast-util-raw 9.1.1+ drops the blank line a fence starts with: parse5 skips a newline right after
 * `<pre>`, and there `<code>` does not end that (syntax-tree/hast-util-raw#34). A comment does, and
 * the sanitizer that follows removes it.
 */
function keepLeadingBlankLines(parent: HastRoot | HastElement): void {
  for (const child of parent.children) {
    if (child.type !== "element") continue;
    const code = child.tagName === "pre" ? child.children[0] : undefined;
    if (code?.type !== "element") {
      keepLeadingBlankLines(child);
      continue;
    }
    const text = code.children[0];
    if (text?.type === "text" && text.value.startsWith("\n")) code.children.unshift({ type: "comment", value: "" });
  }
}

/** rehype-raw, once it is loaded; until then the HTML shows as written. */
export function rehypeRawHtml({ onLoaded }: { onLoaded?: () => void } = {}) {
  return (tree: HastRoot, file: Parameters<ParseHtml>[1]): HastRoot | undefined => {
    if (!someRawHtml(tree, () => true)) return undefined;
    if (parseHtml) {
      keepLeadingBlankLines(tree);
      return parseHtml(tree, file) as HastRoot;
    }
    someRawHtml(tree, ({ value }, siblings, index) => {
      siblings[index] = { type: "text", value };
      return false;
    });
    loadHtmlParser().then(onLoaded, () => { /* Stays as written; the next render with HTML retries. */ });
    return undefined;
  };
}

export { loadHtmlParser as loadMarkdownHtml };
