"use client";

import { Children, cloneElement, createContext, isValidElement, memo, useCallback, useContext, useEffect, useEffectEvent, useMemo, useRef, useState, type ComponentProps, type MouseEvent, type ReactNode } from "react";
import ReactMarkdown, { type Components, type ExtraProps, type Options as ReactMarkdownOptions } from "react-markdown";
import { useI18n } from "@/hooks/useI18n";
import { copyText } from "@/lib/clipboard";
import { resolveLocalFileHref, resolveLocalFileLink, shouldOpenLocalFileInApp, type FileLinkTarget } from "@/lib/file-links";
import { encodeFilePathForApi } from "@/lib/file-paths";
import { isAudioPath, isVideoPath } from "@/lib/file-types";
import { markdownTextLayoutRemarkPlugins, isExternalMarkdownHref, jumpToMarkdownFragment, markdownAppUrlTransform, markdownDocumentRehypePlugins, markdownRehypePlugins, markdownRemarkPlugins, markdownUrlTransform, markdownUserRemarkPlugins, normalizeDisplayMath, remarkAnswerHeadingMarkers } from "@/lib/markdown";
import { createStreamingMarkdownSplitter, leadingLinkDefinitions } from "@/lib/streaming-markdown-blocks";
import { useLazyMarkdownPlugins } from "@/hooks/useLazyMarkdownPlugins";
import { isPlantUmlLang } from "@/lib/plantuml";
import { ImagePreview } from "./ImagePreview";
import { MermaidBlock, CodeBlock, PreviewFrame } from "./MermaidBlock";
import { parseFenceBlock } from "@/lib/markdown-fence";
import { parseUnifiedPatch, type SplitDiffFile } from "@/lib/patch";
import { SplitFilesView } from "./MessageViewPatch";
import { PlantUmlBlock } from "./PlantUmlBlock";
import { SvgBlock } from "./SvgBlock";


function PatchFence({ lang, code, files }: { lang: string; code: string; files: SplitDiffFile[] }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const copy = () => {
    copyText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }, () => {});
  };
  return (
    <PreviewFrame lang={lang} actions={
      <button type="button" onClick={copy} className="markdown-code-action">
        {copied ? t("i18n.copied") : t("i18n.copy")}
      </button>
    }>
      <SplitFilesView files={files} noToolHeader />
    </PreviewFrame>
  );
}

const MarkdownLinkContext = createContext(false);

type MarkdownRenderConfig = Pick<ReactMarkdownOptions, "remarkPlugins" | "rehypePlugins" | "urlTransform" | "components"> & { definitions: string };

/** 代码块渲染：已解析的围栏与流式中未闭合的围栏共用同一分支，避免样式与行为分叉。 */
function renderCodeBlock(raw: string, lang: string, isStreaming?: boolean) {
  const code = raw.replace(/\n$/, "");
  if (lang === "mermaid") return <MermaidBlock code={code} isStreaming={isStreaming} defaultPreview />;
  if (lang === "svg") return <SvgBlock code={code} isStreaming={isStreaming} />;
  if (isPlantUmlLang(lang)) return <PlantUmlBlock code={code} lang={lang} isStreaming={isStreaming} />;
  if (!isStreaming && (lang === "diff" || lang === "patch")) {
    const files = parseUnifiedPatch(code);
    if (files) return <PatchFence lang={lang} code={code} files={files} />;
  }
  return <CodeBlock code={code} lang={lang} isStreaming={isStreaming} />;
}

/**
 * 流式前缀块。`source` 与 `config` 都按值稳定（同一段文本、父组件 memo 化的配置），
 * 块内容不再变化时 memo 会直接跳过，于是每帧只需要重新解析仍在增长的尾部。
 */
const StreamingMarkdownBlock = memo(function StreamingMarkdownBlock({ source, config }: { source: string; config: MarkdownRenderConfig }) {
  const plugins = useLazyMarkdownPlugins(config.rehypePlugins);
  // Only a standalone closed fence can switch to preview before message_end.
  const fence = parseFenceBlock(source);
  if (fence?.closed && (fence.lang === "diff" || fence.lang === "patch" || fence.lang === "mermaid" || fence.lang === "svg" || isPlantUmlLang(fence.lang))) {
    return renderCodeBlock(fence.code + "\n", fence.lang, false);
  }
  return (
    <ReactMarkdown
      remarkPlugins={config.remarkPlugins}
      rehypePlugins={plugins}
      urlTransform={config.urlTransform}
      components={config.components}
    >
      {config.definitions + source}
    </ReactMarkdown>
  );
});

// 单段、长容器和共享引用定义的文档缺少独立切点。只合并 Markdown 解析，
// 新文字立即作为 React 文本节点显示。定时器从首个增量算起，连续输入不会推迟它。
function LongStreamingTail({ source, config }: { source: string; config: MarkdownRenderConfig }) {
  const [parsed, setParsed] = useState(source);
  const flush = useEffectEvent(() => setParsed(source));
  const pending = source !== parsed;
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => flush(), 160);
    return () => clearTimeout(timer);
  }, [pending, parsed]);

  if (pending && (!source.startsWith(parsed) || source.length - parsed.length >= 2048)) {
    setParsed(source);
  }
  return (
    <>
      <StreamingMarkdownBlock source={parsed} config={config} />
      {pending && <span className="markdown-stream-delta">{source.slice(parsed.length)}</span>}
    </>
  );
}

interface MarkdownBodyProps {
  children: string;
  className?: string;
  isStreaming?: boolean;
  cwd?: string;
  sessionId?: string;
  onOpenFile?: (filePath: string, target?: FileLinkTarget | number) => void;
  /** A document reader's own links: relative paths and `#headings` stay in the reader. */
  onNavigateLink?: (href: string) => void;
  /** Text the user typed: every line ending is a line break and raw HTML shows as text, as in pi's TUI. */
  keepLineBreaks?: boolean;
  /** An extension's custom message: keepLineBreaks, plus each paragraph line's indent, as in pi's TUI. */
  keepTextLayout?: boolean;
  /** 本轮最终回答：给顶层 h1/h2 打标记，供大纲跳到正文时逐个对上（预览用同一套规则）。 */
  markAnswerHeadings?: boolean;
  /**
   * 这段文本是最终回答里的第几个内容块（`splitFinalAssistantBlocks` 的下标）。
   * 大纲预览逐块渲染，点击标题时用「块下标 + 块内标题下标」定位正文，
   * 不依赖跨块的累计编号 —— 拼接解析与逐块渲染的顶层结构本来就可能不同。
   */
  answerBlockIndex?: number;
}

function MarkdownImage({
  src,
  alt,
  cwd,
  sessionId,
  ...props
}: ComponentProps<"img"> & ExtraProps & { cwd?: string; sessionId?: string }) {
  const insideLink = useContext(MarkdownLinkContext);
  delete props.node;
  const href = typeof src === "string" ? src : undefined;
  const filePath = href ? resolveLocalFileHref(href, cwd) : null;
  // 项目目录外的图片（如 /tmp 截图）需要会话 ID，供文件 API 核验历史引用。
  const mediaSrc = filePath
    ? `/api/files/${encodeFilePathForApi(filePath)}?type=read${sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : ""}`
    : href;
  // `![](take.wav)` is how a model shows a sound or clip it made, and an <img>
  // cannot play it. The file API already streams both with range requests.
  const mediaPath = filePath ?? href?.split(/[?#]/, 1)[0] ?? "";
  const label = alt?.trim() ? alt : undefined;
  if (isAudioPath(mediaPath)) {
    return <audio controls preload="metadata" src={mediaSrc} aria-label={label} />;
  }
  if (isVideoPath(mediaPath)) {
    return <video controls playsInline preload="metadata" src={mediaSrc} aria-label={label} />;
  }
  // Dynamic local paths are served directly by the file API.
  // eslint-disable-next-line @next/next/no-img-element
  const image = <img src={mediaSrc} alt={alt ?? ""} loading="lazy" {...props} />;
  if (!mediaSrc || insideLink) return image;
  return (
    <ImagePreview src={mediaSrc} alt={alt ?? ""} className="markdown-image">
      {image}
    </ImagePreview>
  );
}

/**
 * A display formula with a Copy button for its LaTeX, as code fences have
 * (#1380). The button sits outside KaTeX's scroller, so it stays put while a
 * wide formula scrolls; it shows on hover where there is one (app/globals.css).
 */
function MathDisplay({ source, children }: { source: string; children: ReactNode }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const copy = () => {
    // A refused copy is silent: no "Copied", and the rejection is handled
    // so it never surfaces as an unhandled one (lib/clipboard.ts).
    copyText(source).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }, () => {});
  };
  return (
    <div className="markdown-math-display">
      {children}
      <button type="button" onClick={copy} className="markdown-code-action markdown-math-copy">
        {copied ? t("i18n.copied") : t("i18n.copy")}
      </button>
    </div>
  );
}

interface MarkdownListItemProps {
  children?: ReactNode;
  className?: string;
}

function renderListItems(children: ReactNode, ordered: boolean, start = 1) {
  let itemIndex = 0;
  return Children.map(children, (child) => {
    if (!isValidElement<MarkdownListItemProps>(child)) return child;

    const isTaskItem = child.props.className?.split(" ").includes("task-list-item") ?? false;
    const marker = isTaskItem ? null : ordered ? `${start + itemIndex}. ` : "• ";
    itemIndex += 1;
    return cloneElement(
      child,
      child.props,
      marker ? <span className="markdown-list-marker" aria-hidden="true">{marker}</span> : null,
      child.props.children,
    );
  });
}

// 整体 memo：父组件因无关状态重渲染时，相同正文不再重新解析。
export const MarkdownBody = memo(function MarkdownBody({ children, className, isStreaming, cwd, sessionId, onOpenFile, onNavigateLink, keepLineBreaks, keepTextLayout, markAnswerHeadings, answerBlockIndex }: MarkdownBodyProps) {
  const normalizedMarkdown = useMemo(() => {
    // Only backslashes, paired dollars or mixed line endings can trigger a rewrite.
    if (isStreaming && !/\\|\$\$|\r/.test(children)) return children;
    return normalizeDisplayMath(children);
  }, [children, isStreaming]);
  // 回调和配置都通过 ref 读取，让 components 只随 cwd / 流式状态 / 是否有打开文件
  // 能力变化，块级 memo 才能在上游回调换身份时依然命中。
  const onOpenFileRef = useRef(onOpenFile);
  onOpenFileRef.current = onOpenFile;
  const hasOnOpenFile = Boolean(onOpenFile);
  const openFile = useCallback((filePath: string, target?: FileLinkTarget | number) => {
    onOpenFileRef.current?.(filePath, target);
  }, []);
  const onNavigateLinkRef = useRef(onNavigateLink);
  onNavigateLinkRef.current = onNavigateLink;
  const hasOnNavigateLink = Boolean(onNavigateLink);
  // Stable renderer identities keep stateful blocks mounted across message hover updates.
  const components = useMemo<Components>(() => ({
    code({ className, children, ...props }) {
      // node 是 hast 节点，不能当 DOM 属性透传（和下面 ul 一样先摘掉）。
      delete props.node;
      const lang = className?.replace("language-", "").toLowerCase() ?? "";
      const raw = String(children);
      const isBlock = className?.includes("language-") || raw.includes("\n");
      if (isBlock) return renderCodeBlock(raw, lang, isStreaming);
      return (
        <code
          className="markdown-inline-code"
          {...props}
        >
          {children}
        </code>
      );
    },
    pre({ children }) {
      return <>{children}</>;
    },
    ol({ children, start, style, node, ...props }) {
      const firstNumber = typeof start === "number" ? start : 1;
      // 序号画在左内边距里，"10." 以上会被 .markdown-body 的 overflow-x 裁掉，内边距随最大序号位数增长。
      const items = node?.children.filter((child) => child.type === "element" && child.tagName === "li").length ?? 0;
      const digits = String(Math.abs(firstNumber + Math.max(items, 1) - 1)).length;
      return (
        <ol start={start} style={{ ...style, ["--ol-marker-digits" as string]: Math.max(digits, 2) }} {...props}>
          {renderListItems(children, true, firstNumber)}
        </ol>
      );
    },
    ul({ children, ...props }) {
      delete props.node;
      return <ul {...props}>{renderListItems(children, false)}</ul>;
    },
    a({ href, children, ...props }) {
      // `node` is react-markdown metadata, not a DOM attribute.
      delete props.node;
      const navigateLink = hasOnNavigateLink && href && !isExternalMarkdownHref(href) ? href : null;
      if (navigateLink) {
        // 不设置 href：中键或「在新标签页打开」会把相对路径加载到应用自身 URL 上。
        const navigate = () => onNavigateLinkRef.current?.(navigateLink);
        return (
          <MarkdownLinkContext.Provider value={true}>
            <a {...props} role="link" tabIndex={0} onClick={navigate} onKeyDown={(event) => { if (event.key === "Enter") navigate(); }}>
              {children}
            </a>
          </MarkdownLinkContext.Provider>
        );
      }
      if (href?.startsWith("#")) {
        // An in-page link: never a second tab of Pi Web.
        return (
          <MarkdownLinkContext.Provider value={true}>
            <a href={href} {...props} onClick={jumpToMarkdownFragment}>
              {children}
            </a>
          </MarkdownLinkContext.Provider>
        );
      }
      const fileLink = hasOnOpenFile ? resolveLocalFileLink(href, cwd) : null;
      if (!fileLink || !hasOnOpenFile) {
        return (
          <MarkdownLinkContext.Provider value={true}>
            <a href={href} {...props} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          </MarkdownLinkContext.Provider>
        );
      }

      const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
        if (!shouldOpenLocalFileInApp(event)) return;
        const target = event.currentTarget.getAttribute("target");
        if (target && target !== "_self") return;
        event.preventDefault();
        openFile(fileLink.path, fileLink.target);
      };

      return (
        <MarkdownLinkContext.Provider value={true}>
          <a href={href} {...props} onClick={handleClick}>
            {children}
          </a>
        </MarkdownLinkContext.Provider>
      );
    },
    img(props) {
      return <MarkdownImage cwd={cwd} sessionId={sessionId} {...props} />;
    },
    div({ node, children, ...props }) {
      const source = node?.properties?.dataMathSource;
      if (typeof source === "string") return <MathDisplay source={source}>{children}</MathDisplay>;
      return <div {...props}>{children}</div>;
    },
    table({ children }) {
      // The frame draws the border; the scroller inside it fades its scrolled
      // edges, which on the bordered box would fade the border too.
      return (
        <div className="markdown-table-frame">
          <div className="markdown-table-wrap">
            <table>{children}</table>
          </div>
        </div>
      );
    },
  }), [cwd, sessionId, hasOnNavigateLink, hasOnOpenFile, isStreaming, openFile]);

  const definitions = isStreaming ? leadingLinkDefinitions(normalizedMarkdown) : "";
  const renderConfig = useMemo<MarkdownRenderConfig>(() => {
    const baseRemarkPlugins = keepTextLayout ? markdownTextLayoutRemarkPlugins : keepLineBreaks ? markdownUserRemarkPlugins : markdownRemarkPlugins;
    return {
      // 最终回答的顶层标题带上标记，大纲跳到正文时才能和预览逐个对上。
      remarkPlugins: markAnswerHeadings ? [...(baseRemarkPlugins ?? []), remarkAnswerHeadingMarkers] : baseRemarkPlugins,
      rehypePlugins: hasOnNavigateLink ? markdownDocumentRehypePlugins : markdownRehypePlugins,
      // 没有文件打开回调时仍需保留 obsidian://、vscode:// 等桌面应用链接。
      urlTransform: hasOnOpenFile ? markdownUrlTransform : markdownAppUrlTransform,
      definitions,
      components,
    };
  }, [components, definitions, hasOnNavigateLink, hasOnOpenFile, keepLineBreaks, keepTextLayout, markAnswerHeadings]);
  const documentPlugins = useLazyMarkdownPlugins(renderConfig.rehypePlugins);
  const split = useMemo(() => isStreaming ? createStreamingMarkdownSplitter() : null, [isStreaming]);
  const streamingSplit = useMemo(() => split?.(normalizedMarkdown.slice(definitions.length)), [split, normalizedMarkdown, definitions]);
  const tail = streamingSplit?.tail ?? "";
  const longTail = tail.length >= 4096 && !(/^(?:```|~~~)/.test(tail) && parseFenceBlock(tail));
  const blocks = streamingSplit?.blocks;
  const prefix = useMemo(() => blocks?.map((block, index) => (
    <StreamingMarkdownBlock key={index} source={block} config={renderConfig} />
  )), [blocks, renderConfig]);

  return (
    <div className={["markdown-body", className].filter(Boolean).join(" ")} data-answer-block={answerBlockIndex}>
      {streamingSplit ? (
        <>
          {prefix}
          {longTail ? (
            <LongStreamingTail source={tail} config={renderConfig} />
          ) : tail ? (
            <StreamingMarkdownBlock source={tail} config={renderConfig} />
          ) : null}
          {/* 未闭合的代码围栏按纯文本渲染，闭合后它会成为普通块重新解析。 */}
          {streamingSplit.openFence ? renderCodeBlock(
            streamingSplit.openFence.code,
            streamingSplit.openFence.info.trim().split(/\s+/)[0]?.toLowerCase() ?? "",
            isStreaming,
          ) : null}
        </>
      ) : (
        <ReactMarkdown
          remarkPlugins={renderConfig.remarkPlugins}
          rehypePlugins={documentPlugins}
          urlTransform={renderConfig.urlTransform}
          components={renderConfig.components}
        >
          {normalizedMarkdown}
        </ReactMarkdown>
      )}
    </div>
  );
});
