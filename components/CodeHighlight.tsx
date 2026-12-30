"use client";

// 代码高亮渲染组件（React.lazy 懒加载目标）。
// 与 lib/prism-languages.ts 配合：语言定义按需加载，加载完成前渲染纯文本
// 占位（样式与高亮结果接近，避免布局跳动）。未知语言或加载失败也回退纯文本。

import { memo } from "react";
import type { SyntaxHighlighterProps } from "react-syntax-highlighter";
import renderSyntaxNode from "react-syntax-highlighter/dist/esm/create-element";
import PrismLight from "react-syntax-highlighter/dist/esm/prism-light";
import vs from "react-syntax-highlighter/dist/esm/styles/prism/vs";
import vscDarkPlus from "react-syntax-highlighter/dist/esm/styles/prism/vsc-dark-plus";
import { useHighlightTurn } from "@/hooks/usePrismLanguages";
import { useTheme } from "@/hooks/useTheme";
import { languageOfFile } from "@/lib/file-languages";


// 暗色主题使用 background 简写，交由 customStyle 统一管理以免切换主题时重置背景。
const codeBlockDarkTheme = { ...vscDarkPlus, 'pre[class*="language-"]': { ...vscDarkPlus['pre[class*="language-"]'] } };
delete codeBlockDarkTheme['pre[class*="language-"]'].background;
type CodeLinesProps = Parameters<NonNullable<SyntaxHighlighterProps["renderer"]>>[0];

/**
 * A fence's lines, each a row of its number and its text (`.markdown-code-line`
 * in app/globals.css): long lines wrap, as in pi's TUI, and a wrapped line goes
 * on under its own text, never under the number. The text keeps the row's own
 * classes, which color the later lines of a token that spans several (a block
 * comment).
 */
function renderCodeLines({ rows, stylesheet, useInlineStyles }: CodeLinesProps) {
  return rows.map((row, index) => {
    const children = row.children ?? [];
    const number = children[0]?.properties?.className.includes("react-syntax-highlighter-line-number") ? children[0] : null;
    const text = {
      ...row,
      properties: { ...row.properties, className: [...(row.properties?.className ?? []), "markdown-code-line-text"] },
      children: number ? children.slice(1) : children,
    };
    return (
      <span key={index} className="markdown-code-line">
        {number && renderSyntaxNode({ node: number, stylesheet, useInlineStyles, key: "number" })}
        {renderSyntaxNode({ node: text, stylesheet, useInlineStyles, key: "text" })}
      </span>
    );
  });
}

interface CodeHighlightProps {
  code: string;
  lang: string;
  isDark: boolean;
}

function exceedsHighlightLimit(text: string): boolean {
  if (text.length > 100_000) return true;
  let lines = text.endsWith("\n") ? 0 : 1;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
    if (++lines > 500) return true;
  }
  return false;
}

export const FileText = memo(function FileText({ text, path }: { text: string; path: string }) {
  const { isDark } = useTheme();
  // Keep huge single-line files and long outputs off the main-thread tokenizer.
  const language = exceedsHighlightLimit(text) ? "text" : languageOfFile(path);
  const ready = useHighlightTurn(language, text.length);
  if (!ready) return <>{text}</>;
  return (
    <PrismLight language={language} style={isDark ? codeBlockDarkTheme : vs}
      PreTag="span" CodeTag="span" wrapLongLines
      customStyle={{ margin: 0, padding: 0, border: 0, backgroundColor: "transparent", display: "inline",
        overflow: "visible", fontFamily: "inherit", fontSize: "inherit", lineHeight: "inherit",
        whiteSpace: "inherit", overflowWrap: "inherit", wordBreak: "inherit" }}
      codeTagProps={{ style: { fontFamily: "var(--font-mono)", fontWeight: "var(--font-mono-weight)" } }}
    >{text}</PrismLight>
  );
});

export default function CodeHighlight({ code, lang, isDark }: CodeHighlightProps) {
  const ready = useHighlightTurn(lang, code.length);
  if (!ready) {
    return (
      <pre className="markdown-code-plain" style={{ margin: 0, padding: "11px 13px", fontSize: "calc(12.5px + var(--chat-font-size-offset, 0px))", lineHeight: 1.62, fontWeight: "var(--font-mono-weight)", borderRadius: 0, overflow: "auto", backgroundColor: "color-mix(in srgb, var(--bg) 92%, var(--bg-panel))" }}>
        <code style={{ fontFamily: "var(--font-mono)", fontWeight: "var(--font-mono-weight)", background: "none" }}>{code}</code>
      </pre>
    );
  }

  return (
    <PrismLight
      language={lang || "text"}
      style={isDark ? codeBlockDarkTheme : vs}
      showLineNumbers
      lineNumberStyle={{ color: "var(--text-dim)", fontStyle: "normal", flexShrink: 0 }}
      renderer={renderCodeLines}
      customStyle={{
        margin: 0,
        padding: "11px 13px",
        fontSize: "calc(12.5px + var(--chat-font-size-offset, 0px))",
        lineHeight: 1.62,
        fontWeight: "var(--font-mono-weight)",
        // 浅色 vs 主题自带 1px #ddd 边框，边框由外层 .markdown-code-block 负责。
        border: "none",
        borderRadius: 0,
        // 只能用 backgroundColor：Prism 浅色主题用 background-color、暗色主题用 background 简写，
        // 混用会让 React 的样式 diff 在切换主题时互相覆盖，导致背景丢失。
        backgroundColor: "color-mix(in srgb, var(--bg) 92%, var(--bg-panel))",
      }}
      codeTagProps={{ style: { fontFamily: "var(--font-mono)", fontWeight: "var(--font-mono-weight)" } }}
    >
      {code}
    </PrismLight>
  );
}
