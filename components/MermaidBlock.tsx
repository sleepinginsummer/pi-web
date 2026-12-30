"use client";

import { lazy, memo, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { useBackToClose } from "@/hooks/useBackToClose";
import { useFoldInPlace } from "@/hooks/useFoldInPlace";
import { useTheme } from "@/hooks/useTheme";
import { useI18n } from "@/hooks/useI18n";
import { copyText } from "@/lib/clipboard";
import { renderMermaidDiagram } from "@/lib/mermaid-runtime";

// 代码高亮按需加载（见 lib/prism-languages.ts）：主 bundle 不再包含
// react-syntax-highlighter 的全量语言表，首次遇到代码块时才加载对应语言 chunk。
const LazyCodeHighlight = lazy(() => import("./CodeHighlight"));

interface MermaidBlockProps {
  code: string;
  isStreaming?: boolean;
  defaultPreview?: boolean;
}

const ZOOM_STEP = 0.25;
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 3;

export function downloadSvgFile(xml: string, filename: string): void {
  const url = URL.createObjectURL(new Blob([xml], { type: "image/svg+xml;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function downloadMermaidSvg(svg: SVGSVGElement): void {
  // Mermaid's HTML serialization can leave void tags such as <br> unclosed.
  downloadSvgFile(new XMLSerializer().serializeToString(svg), "mermaid-diagram.svg");
}

type RenderState =
  | { key: string; status: "loading" }
  | { key: string; status: "error" }
  | { key: string; status: "ready"; svg: string };

// The fork's renderer already serializes Mermaid initialization, parsing and rendering.
// Keep the SVG across the streaming-to-final remount, sharing in-flight work as well.
export function cachedMermaidRenderer(render: typeof renderMermaidDiagram) {
  const cache = new Map<string, string>();
  const pending = new Map<string, Promise<string>>();
  const keyOf = (code: string, dark: boolean) => `${dark ? "dark" : "light"}\n${code}`;
  function get(code: string, dark: boolean) {
    const key = keyOf(code, dark);
    const hit = cache.get(key);
    if (hit !== undefined) {
      cache.delete(key);
      cache.set(key, hit);
      return Promise.resolve(hit);
    }
    const running = pending.get(key);
    if (running) return running;
    const request = render(code, dark).then((svg) => {
      cache.set(key, svg);
      const oldest = cache.keys().next().value;
      if (cache.size > 64 && oldest !== undefined) cache.delete(oldest);
      return svg;
    }).finally(() => pending.delete(key));
    pending.set(key, request);
    return request;
  }
  return { get, keyOf, peek: (key: string) => cache.get(key) };
}
const diagrams = cachedMermaidRenderer(renderMermaidDiagram);

export function MermaidBlock({ code, isStreaming, defaultPreview = false }: MermaidBlockProps) {
  const { isDark } = useTheme();
  const { t } = useI18n();
  const [showPreview, setShowPreview] = useState(defaultPreview);
  const currentKey = diagrams.keyOf(code, isDark);
  const previewVisible = showPreview && !isStreaming;
  const [renderState, setRenderState] = useState<RenderState | null>(() => {
    const svg = previewVisible ? diagrams.peek(currentKey) : undefined;
    return svg === undefined ? null : { key: currentKey, status: "ready", svg };
  });
  const [zoomOpen, setZoomOpen] = useState(false);
  const previewRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!previewVisible) return;
    const hit = diagrams.peek(currentKey);
    if (hit !== undefined) {
      setRenderState({ key: currentKey, status: "ready", svg: hit });
      return;
    }

    let cancelled = false;
    setRenderState({ key: currentKey, status: "loading" });

    const render = async () => {
      // 加载、主题初始化与渲染都在 lib/mermaid-runtime.ts 的单例队列里串行执行：
      // mermaid 的配置和测量容器是全局的，多张图并发会互相覆盖。
      const svg = await diagrams.get(code, isDark);
      if (!cancelled) {
        setRenderState({ key: currentKey, status: "ready", svg });
      }
    };

    render().catch(() => {
      if (!cancelled) setRenderState({ key: currentKey, status: "error" });
    });

    return () => {
      cancelled = true;
    };
  }, [code, currentKey, isDark, previewVisible]);

  const previewButton = (
    <PreviewToggleButton
      isStreaming={isStreaming}
      previewVisible={previewVisible}
      onToggle={() => setShowPreview((v) => !v)}
      title={previewVisible ? t("i18n.showMermaidSource") : t("i18n.previewMermaid")}
    />
  );

  if (!previewVisible) {
    return <CodeBlock code={code} lang="mermaid" headerAction={previewButton} isStreaming={isStreaming} />;
  }

  const body = renderState?.key === currentKey && renderState.status === "error" ? (
      <div className="mermaid-block mermaid-block-error">{t("i18n.invalidMermaid")}</div>
    ) : renderState?.key !== currentKey || renderState.status !== "ready" ? (
      <div className="mermaid-block mermaid-block-loading" aria-label={t("i18n.renderingMermaid")} />
    ) : (
      <>
        {!zoomOpen && (
          <button
            ref={previewRef}
            type="button"
            className="mermaid-block mermaid-preview-button"
            title={t("i18n.openMermaidViewer")}
            aria-label={t("i18n.openMermaidViewer")}
            onClick={() => setZoomOpen(true)}
            dangerouslySetInnerHTML={{ __html: renderState.svg }}
          />
        )}
        {zoomOpen && (
          <DiagramZoomDialog title={t("i18n.mermaidDiagram")} label={t("i18n.mermaidViewer")} onClose={() => setZoomOpen(false)}>
            <div dangerouslySetInnerHTML={{ __html: renderState.svg }} />
          </DiagramZoomDialog>
        )}
      </>
    );

  return (
    <PreviewFrame
      lang="mermaid"
      actions={
        <>
          {renderState?.key === currentKey && renderState.status === "ready" && (
            <SvgDownloadButton
              onClick={() => {
                const svg = previewRef.current?.querySelector("svg");
                if (svg) downloadMermaidSvg(svg);
              }}
            />
          )}
          {previewButton}
        </>
      }
    >
      {body}
    </PreviewFrame>
  );
}

// What a previewed fence (mermaid here, svg in components/SvgBlock.tsx,
// plantuml in components/PlantUmlBlock.tsx) shares:
// the header with its toggle and download button, and the zoom viewer.

export function PreviewToggleButton({ isStreaming, previewVisible, onToggle, title, previewLabel }: {
  isStreaming?: boolean;
  previewVisible: boolean;
  onToggle: () => void;
  /** What a click shows: the source while the preview is visible, else the preview. */
  title: string;
  /** The label that turns the preview on, when "Preview" would not say enough. */
  previewLabel?: string;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      onClick={onToggle}
      disabled={isStreaming}
      title={isStreaming ? t("i18n.previewAfterStreaming") : title}
      className={["markdown-code-action", previewVisible ? "is-active" : ""].filter(Boolean).join(" ")}
    >
      {previewVisible ? t("i18n.source") : previewLabel ?? t("i18n.preview")}
    </button>
  );
}

export function SvgDownloadButton({ onClick }: { onClick: () => void }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="markdown-code-action"
      title={`${t("i18n.downloadFile")} (SVG)`}
      aria-label={`${t("i18n.downloadFile")} (SVG)`}
      onClick={onClick}
    >
      SVG
    </button>
  );
}

export function PreviewFrame({ lang, actions, children }: { lang: string; actions: ReactNode; children: ReactNode }) {
  return (
    <div className="markdown-code-block">
      <div className="markdown-code-header">
        <span className="markdown-code-lang">{lang}</span>
        <div className="markdown-code-actions">{actions}</div>
      </div>
      {children}
    </div>
  );
}

export function DiagramZoomDialog({ title, label, onClose, children }: {
  title: string;
  label: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  useBackToClose(true, onClose);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [zoom, setZoom] = useState(1);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialog.showModal();

    return () => {
      document.body.style.overflow = previousOverflow;
      if (dialog.open) dialog.close();
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="mermaid-zoom-dialog"
      aria-label={label}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        onClose();
      }}
    >
      <div className="mermaid-zoom-layout">
        <div className="mermaid-zoom-toolbar">
          <span className="mermaid-zoom-title">{title}</span>
          <div className="mermaid-zoom-actions">
            <div className="mermaid-zoom-stepper">
              <button
                type="button"
                onClick={() => setZoom((value) => Math.max(ZOOM_MIN, value - ZOOM_STEP))}
                disabled={zoom <= ZOOM_MIN}
                title={t("i18n.zoomOut")}
                aria-label={t("i18n.zoomOut")}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="M5 12h14" />
                </svg>
              </button>
              <span className="mermaid-zoom-value">{Math.round(zoom * 100)}%</span>
              <button
                type="button"
                onClick={() => setZoom((value) => Math.min(ZOOM_MAX, value + ZOOM_STEP))}
                disabled={zoom >= ZOOM_MAX}
                title={t("i18n.zoomIn")}
                aria-label={t("i18n.zoomIn")}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="M12 5v14M5 12h14" />
                </svg>
              </button>
            </div>
            <button
              type="button"
              className="mermaid-zoom-icon-button"
              onClick={() => setZoom(1)}
              title={t("i18n.fitToWidth")}
              aria-label={t("i18n.fitToWidth")}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5" />
              </svg>
            </button>
            <button
              type="button"
              className="mermaid-zoom-icon-button"
              onClick={onClose}
              title={t("i18n.close")}
              aria-label={t("i18n.close")}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <path d="M6 6l12 12M18 6 6 18" />
              </svg>
            </button>
          </div>
        </div>
        <div
          className="mermaid-zoom-viewport"
          onClick={(event) => {
            if (event.target === event.currentTarget) onClose();
          }}
        >
          <div className="mermaid-zoom-canvas" style={{ width: `${zoom * 100}%` }}>
            {children}
          </div>
        </div>
      </div>
    </dialog>
  );
}

interface CodeBlockProps {
  code: string;
  lang: string;
  headerAction?: ReactNode;
  isStreaming?: boolean;
}


/** Lines per piece of a streaming fence. */
const STREAM_CHUNK_LINES = 64;

/** A finished piece of a streaming fence: same text, so React leaves it alone. */
const FrozenCodeChunk = memo(function FrozenCodeChunk({ text }: { text: string }) {
  return <span className="markdown-code-stream-chunk is-frozen">{text}</span>;
});

/**
 * A streaming fence's text in pieces of STREAM_CHUNK_LINES lines. Each chunk
 * only the last piece changes: React rewrites one short text node instead of
 * the whole fence, and the finished pieces, laid out on their own
 * (`content-visibility`, app/globals.css), are skipped while off screen.
 */
function StreamingCodeChunks({ code }: { code: string }) {
  const pieces: string[] = [];
  let start = 0;
  let lines = 0;
  for (let index = code.indexOf("\n"); index !== -1; index = code.indexOf("\n", index + 1)) {
    lines += 1;
    if (lines === STREAM_CHUNK_LINES) {
      // The newline between pieces is the block break itself: kept in the
      // text, a copied selection would get a blank line at every piece.
      pieces.push(code.slice(start, index));
      start = index + 1;
      lines = 0;
    }
  }
  const tail = code.slice(start);
  return (
    <>
      {pieces.map((text, index) => <FrozenCodeChunk key={index} text={text} />)}
      <span className="markdown-code-stream-chunk">{tail}</span>
    </>
  );
}

/**
 * Syntax-highlighted code block with copy button.
 * Used as the "source" view for mermaid blocks and for all non-mermaid code fences.
 */
export function CodeBlock({ code, lang, headerAction, isStreaming }: CodeBlockProps) {
  const { isDark } = useTheme();
  const { t } = useI18n();
  const [open, setOpen] = useState(true);
  const { ref: headerRef, holdPlace } = useFoldInPlace<HTMLDivElement>(open);
  const [copied, setCopied] = useState(false);

  const copy = () => {
    // A refused copy is silent: no "Copied", and the rejection is handled
    // so it never surfaces as an unhandled one (lib/clipboard.ts).
    copyText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }, () => {});
  };

  return (
    <div className="markdown-code-block" dir="ltr">
      <div ref={headerRef} className={`markdown-code-header${open ? "" : " is-folded"}`}>
        {isStreaming ? <span className="markdown-code-lang">{lang || "text"}</span> : (
          <button
            type="button"
            className="markdown-code-lang markdown-code-fold"
            aria-expanded={open}
            title={t(open ? "i18n.collapse" : "i18n.expand")}
            onClick={() => {
              if (open) holdPlace();
              setOpen(!open);
            }}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="4 2.5 7.5 6 4 9.5" />
            </svg>
            {lang || "text"}
          </button>
        )}
        <div className="markdown-code-actions">
          {headerAction}
          <button
            onClick={copy}
            className="markdown-code-action"
          >
            {copied ? t("i18n.copied") : t("i18n.copy")}
          </button>
        </div>
      </div>
      {!open ? null : isStreaming ? (
        <pre className="markdown-code-plain" style={{ margin: 0, padding: "11px 13px", fontSize: "calc(12.5px + var(--chat-font-size-offset, 0px))", lineHeight: 1.62, borderRadius: 0, overflow: "auto", backgroundColor: "color-mix(in srgb, var(--bg) 92%, var(--bg-panel))" }}>
          <code style={{ fontFamily: "var(--font-mono)", background: "none" }}><StreamingCodeChunks code={code} /></code>
        </pre>
      ) : <Suspense
        fallback={(
          <pre className="markdown-code-plain" style={{ margin: 0, padding: "11px 13px", fontSize: "calc(12.5px + var(--chat-font-size-offset, 0px))", lineHeight: 1.62, borderRadius: 0, overflow: "auto", backgroundColor: "color-mix(in srgb, var(--bg) 92%, var(--bg-panel))" }}>
            <code style={{ fontFamily: "var(--font-mono)", background: "none" }}>{code}</code>
          </pre>
        )}
      >
        <LazyCodeHighlight code={code} lang={lang || "text"} isDark={isDark} />
      </Suspense>}
    </div>
  );
}
