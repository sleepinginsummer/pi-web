"use client";

import { useMemo, useState } from "react";
import { useFoldInPlace } from "@/hooks/useFoldInPlace";
import { useI18n } from "@/hooks/useI18n";
import { copyText } from "@/lib/clipboard";
import { collapsesCustomMessageContent } from "@/lib/message-display";
import { sliceText } from "@/lib/text-cut";
import { readTaskReturn } from "@/lib/task-return";
import type { CustomMessage, ImageContent } from "@/lib/types";
import { MarkdownBody } from "./MarkdownBody";
import { formatMessageTime, getMessageImages, getMessageText, MessageImage } from "./MessageContentPrimitives";
import { TaskReturnRow } from "./TaskReturnRow";
import { useTaskDisclosure } from "./useTaskDisclosure";
interface Props {
  message: CustomMessage;
  resolvedTaskReturnInfo?: import("@/lib/task-return").TaskReturnInfo;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
  /**
   * 任务返回的消息（后台命令、定时任务、review、子代理回报）由外部控制展开：
   * ChatWindow 折叠任务触发的那一轮时传进来，点这一行展开整轮。不传时本组件自己管。
   */
  taskReturn?: { expanded: boolean; onToggle: () => void };
  /** 搜索、大纲或阅读位置恢复命中该消息时展开正文。 */
  revealToken?: unknown;
}
/** 渲染扩展自定义消息，并在该边界内适配扩展专属展示协议。 */
export function CustomMessageView({ message, cwd, onOpenFile, taskReturn, revealToken, resolvedTaskReturnInfo }: Props) {
  const { t } = useI18n();
  // 任务返回的消息（后台命令、定时任务、review、子代理回报）收成一行事件条：这一行管展开，
  // 展开后下面才是原来的卡片。回合折叠时由 ChatWindow 控制，否则本组件自己管。
  const taskReturnInfo = useMemo(() => resolvedTaskReturnInfo ?? readTaskReturn(message), [message, resolvedTaskReturnInfo]);
  const disclosure = useTaskDisclosure(revealToken);
  const rowOpen = taskReturn?.expanded ?? disclosure.expanded;
  const toggleRow = taskReturn?.onToggle ?? disclosure.toggle;
  // 与 pi TUI 一致，展示的自定义消息默认展开；只有定时任务、后台命令这类反复出现
  // 且正文很长的唤醒消息默认折叠成预览（任务返回的消息展开后直接给全文）。
  // display:false 的消息在上层直接跳过。
  const [contentExpanded, setContentExpanded] = useState(() => taskReturnInfo !== null || !collapsesCustomMessageContent(message.customType));
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const rawText = getMessageText(message.content);
  const shadowEvent = message.customType === "shadow-mind" ? readShadowMindEvent(message.details) : null;
  const title = shadowEvent ? formatShadowMindTitle(shadowEvent) : (message.customType || "extension");
  const text = shadowEvent ? formatShadowMindEvent(shadowEvent, t) : rawText;
  const images = getMessageImages(message.content);
  const hasDetails = message.details !== undefined;
  const detailsText = hasDetails ? safeJson(message.details) : "";
  // 任务事件条是唯一的正文折叠开关，避免定位只展开外层却仍被卡片标题挡住。
  const bodyExpanded = taskReturnInfo ? rowOpen : contentExpanded;
  const { ref: headerRef, holdPlace } = useFoldInPlace<HTMLDivElement>(bodyExpanded);
  const toggleBody = () => {
    if (bodyExpanded) holdPlace();
    if (taskReturnInfo) toggleRow();
    else setContentExpanded((value) => !value);
  };
  const contentView: CustomMessageContentView = bodyExpanded
    ? { mode: "expanded", text, images, cwd, onOpenFile }
    : { mode: "collapsed", preview: text ? previewText(text) : null, onExpand: () => setContentExpanded(true) };
  // 标题栏负责折叠正文；底部按钮只管 details，否则没有 details 的消息将无法折叠。
  const toggle = hasDetails
    ? { mode: "details" as const, expanded: detailsExpanded, onToggle: () => setDetailsExpanded((value) => !value) }
    : null;
  const actionsView: CustomMessageActionsView = {
    copy: text || detailsText
      ? {
          copied,
          onCopy: () => {
            copyText(text || detailsText).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          },
        }
      : null,
    toggle,
  };

  const card = (
    <div style={{ marginBottom: 16 }}>
      <div data-transcript-card="" className="transcript-custom-card" style={{
        border: "1px solid var(--border)",
        borderRadius: 8,
        overflow: "clip",
        background: "var(--bg)",
      }}>
        <div ref={headerRef} className={`transcript-card-header${bodyExpanded ? " is-open" : ""}`}>
          <CustomMessageHeader
            title={title}
            time={formatMessageTime(message.timestamp)}
            expanded={bodyExpanded}
            onToggle={toggleBody}
          />
        </div>
        <CustomMessageContent view={contentView} />
        <CustomMessageActions view={actionsView} />
        <CustomMessageDetails
          visible={hasDetails && detailsExpanded}
          text={detailsText}
        />
      </div>
    </div>
  );

  if (!taskReturnInfo) return card;
  // Folding a task unmounts its card. Restore the surviving row at the
  // position of the header that was clicked, including controlled tasks.
  return (
    <div ref={rowOpen ? undefined : headerRef}>
      <TaskReturnRow info={taskReturnInfo} expanded={rowOpen} onToggle={toggleRow} />
      {rowOpen ? card : null}
    </div>
  );
}

function CustomMessageHeader({ title, time, expanded, onToggle }: {
  title: string;
  time: string | null;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      title={expanded ? t("i18n.collapse") : t("i18n.expand")}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        width: "100%",
        padding: "7px 10px",
        border: "none",
        borderBottom: "1px solid var(--border)",
        background: "var(--bg-panel)",
        color: "var(--text-muted)",
        cursor: "pointer",
        fontSize: 12,
        textAlign: "left",
      }}
    >
      <span title={title} style={{ minWidth: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: 11, fontWeight: 650 }}>
        {title}
      </span>
      {time && <span style={{ marginLeft: "auto", flexShrink: 0, color: "var(--text-dim)", fontSize: 10 }}>{time}</span>}
      <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--text-dim)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0, marginLeft: time ? 0 : "auto", transform: expanded ? "rotate(180deg)" : "none", transition: "transform 0.15s" }}>
        <polyline points="2 3.5 5 6.5 8 3.5" />
      </svg>
    </button>
  );
}

type CustomMessageContentView =
  | { mode: "collapsed"; preview: string | null; onExpand: () => void }
  | { mode: "expanded"; text: string; images: ImageContent[]; cwd?: string; onOpenFile?: (filePath: string) => void };

function CustomMessageContent({ view }: { view: CustomMessageContentView }) {
  const { t } = useI18n();
  if (view.mode === "collapsed") {
    return (
      <button onClick={view.onExpand} style={{
        display: "block",
        width: "100%",
        padding: "8px 10px",
        border: "none",
        background: "transparent",
        color: "var(--text-dim)",
        cursor: "pointer",
        fontSize: 12,
        textAlign: "left",
      }}>
        {view.preview ?? t("i18n.showExtensionMessage")}
      </button>
    );
  }
  return (
    <div style={{ padding: "6px 9px" }}>
      {view.images.length > 0 && (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: view.text ? 8 : 0 }}>
          {view.images.map((image, index) => <MessageImage key={index} image={image} variant="custom" />)}
        </div>
      )}
      {view.text
        ? <MarkdownBody className="markdown-custom-message" keepTextLayout cwd={view.cwd} onOpenFile={view.onOpenFile}>{view.text}</MarkdownBody>
        : <span style={{ color: "var(--text-dim)", fontSize: 12 }}>{t("i18n.noMessage")}</span>}
    </div>
  );
}

type CustomMessageActionsView = {
  copy: { copied: boolean; onCopy: () => void } | null;
  toggle: { mode: "details"; expanded: boolean; onToggle: () => void } | null;
};

function CustomMessageActions({ view }: { view: CustomMessageActionsView }) {
  const { t } = useI18n();
  return (
    <div style={{
      display: "flex",
      alignItems: "center",
      gap: 8,
      padding: "4px 9px",
      borderTop: "1px solid var(--border)",
      background: "var(--bg-subtle)",
    }}>
      {view.copy && (
        <button onClick={view.copy.onCopy} style={{
          padding: "3px 7px",
          border: "none",
          background: "none",
          color: view.copy.copied ? "var(--accent)" : "var(--text-dim)",
          cursor: "pointer",
          fontSize: 11,
        }}>
          {view.copy.copied ? t("i18n.copied") : t("i18n.copy")}
        </button>
      )}
      {view.toggle && (
        <button onClick={view.toggle.onToggle} style={{
          marginLeft: "auto",
          padding: "3px 7px",
          border: "none",
          background: "none",
          color: "var(--text-dim)",
          cursor: "pointer",
          fontSize: 11,
        }}>
          {view.toggle.expanded ? t("i18n.hideDetails") : t("i18n.showDetails")}
        </button>
      )}
    </div>
  );
}

function CustomMessageDetails({ visible, text }: { visible: boolean; text: string }) {
  if (!visible) return null;
  return (
    <pre style={{
      margin: 0,
      padding: "9px 10px",
      borderTop: "1px solid var(--border)",
      background: "var(--bg)",
      color: "var(--text-muted)",
      fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
      lineHeight: 1.5,
      whiteSpace: "pre-wrap",
      wordBreak: "break-word",
      maxHeight: 360,
      overflow: "auto",
      fontFamily: "var(--font-mono)",
    }}>
      {text}
    </pre>
  );
}

type ShadowMindEvent =
  | { event: "run-start"; shadowId: string; model: string | null; thinkingLevel: string | null }
  | { event: "run-end"; shadowId: string; model: string | null; thinkingLevel: string | null; reason: string | null; durationMs: number | null }
  | { event: "runs-aborted"; count: number; reason: string | null };

function readShadowMindEvent(details: unknown): ShadowMindEvent | null {
  if (!details || typeof details !== "object") return null;
  const value = details as Record<string, unknown>;
  if (value.event === "run-start" && typeof value.shadowId === "string") {
    return {
      event: "run-start",
      shadowId: value.shadowId,
      model: typeof value.model === "string" ? value.model : null,
      thinkingLevel: typeof value.thinkingLevel === "string" ? value.thinkingLevel : null,
    };
  }
  if (value.event === "run-end" && typeof value.shadowId === "string") {
    return {
      event: "run-end",
      shadowId: value.shadowId,
      model: typeof value.model === "string" ? value.model : null,
      thinkingLevel: typeof value.thinkingLevel === "string" ? value.thinkingLevel : null,
      reason: typeof value.reason === "string" ? value.reason : null,
      durationMs: typeof value.durationMs === "number" ? value.durationMs : null,
    };
  }
  if (value.event === "runs-aborted" && typeof value.count === "number") {
    return { event: "runs-aborted", count: value.count, reason: typeof value.reason === "string" ? value.reason : null };
  }
  return null;
}

function formatShadowMindTitle(event: ShadowMindEvent): string {
  if (!("model" in event) || !event.model) return "shadow-mind";
  return `shadow-mind ${event.model}${event.thinkingLevel ? `+${event.thinkingLevel}` : ""}`;
}

function formatShadowMindEvent(event: ShadowMindEvent, t: (key: string, values?: Record<string, string | number>) => string): string {
  if (event.event === "run-start") {
    return t("chat.shadowMindStarted", { id: event.shadowId, model: event.model ? t("chat.shadowMindModel", { model: event.model }) : "" }).trim();
  }
  if (event.event === "run-end") {
    const detail = event.reason === "silent" ? t("chat.shadowMindSilent") : t("chat.shadowMindFinishedReason", { reason: event.reason ?? "unknown" });
    return t("chat.shadowMindFinished", { id: event.shadowId, detail, duration: event.durationMs ?? 0 }).trim();
  }
  return t("chat.shadowMindAborted", { count: event.count, reason: event.reason ?? "unknown" });
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** 折叠的自定义消息单行预览：取前 300 个 UTF-16 码元，绝不截断 emoji（#2052）。 */
export function customMessagePreview(text: string): string {
  return sliceText(text, 0, 300).replace(/\s+/g, " ").trim();
}

function previewText(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "Show extension message";
  return normalized.length > 140 ? `${sliceText(normalized, 0, 140)}...` : normalized;
}
