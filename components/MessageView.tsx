"use client";

import { Fragment, memo, useState, useRef, useEffect, useMemo, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import { MarkdownBody } from "./MarkdownBody";
import { SessionReferenceBlock } from "./SessionReferenceBlock";
import { EXPANDABLE_TITLE_STYLE, ExpandableBlock } from "./ExpandableBlock";
import { mapOutsideSessionReferences, splitSessionReferences } from "@/lib/session-reference-block";
import { ThinkingIcon } from "./ThinkingIcon";
import { copyText } from "@/lib/clipboard";
import { createDraftFromUserMessage, type ChatDraft } from "@/lib/draft-store";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { parseCompactionSummary } from "@/lib/compaction-summary";
import { CustomMessageView } from "./CustomMessageView";
import { CopyActionIcon, MessageActions, createForkAction, type MessageAction } from "./MessageActions";
import { useMessageActionsReveal } from "./useMessageActionsReveal";
import { useMessageLongPress } from "./useMessageLongPress";
import { SidebarMenu } from "./SidebarMenu";
import { formatMessageTime as formatTime, getMessageImages, getMessageText, MessageImage } from "./MessageContentPrimitives";
import { getAssistantErrorMessage, getThinkingPreview, hasAssistantAnswer, isAssistantAborted, isAssistantBodyBlock, isAssistantTruncated, isDisplayableAssistantBlock, isHiddenCustomMessage, splitThinkingPieces } from "@/lib/message-display";
import { stripAnsi } from "@/lib/ansi";
import { formatTurnDuration, recordedMs } from "@/lib/turn-duration";
import { type ToolClock, type ToolClocks } from "@/lib/tool-clock";
import { ToolTiming } from "./ToolTiming";
import type { ToolTimingInfo } from "@/lib/tool-timing";
export { formatToolDuration } from "@/lib/tool-timing";
import { editPreviewFile } from "@/lib/edit-preview";
import { diffGapLabel, parseUnifiedPatch, unifiedDiffLines, type SplitDiffCell, type SplitDiffFile, type SplitDiffGap, type UnifiedDiffLine } from "@/lib/patch";
import { isApplyPatchToolName, isEditToolName, isWriteToolName } from "@/lib/tool-names";
import { parseApplyPatchInput, applyPatchPreviewToFiles, applyPatchResultHasFailures, extractApplyPatchPaths, getApplyPatchInputText } from "@/lib/apply-patch";
import { parseSkillMessage } from "@/lib/skill-block";
import { getLongUserMessageStats } from "@/lib/long-user-message";
import { isThinkingExpandedByDefault, THINKING_EXPANDED_EVENT } from "@/lib/thinking-expansion-preference";
import { TurnWrittenFiles } from "./TurnWrittenFiles";
import type { WrittenFile } from "@/lib/turn-written-files";
import { isToolCallExpanded, setToolCallExpanded } from "@/lib/tool-call-expansion";
import type { FileLinkTarget } from "@/lib/file-links";
import { parseSkillExpansion, skillExpansionToCommand } from "@/lib/slash-display";
import type { SubagentToolDetails } from "@/lib/subagent-extension";
import { CODEMODE_TOOL_NAME, codemodeCalls, codemodeScript, codemodeScriptPreview, stripCodemodeHeader } from "@/lib/codemode-view";
import { CodemodeCallList } from "./CodemodeToolView";
import { toolFieldsOfInput, toolInputPreview, type ToolField } from "@/lib/tool-fields";
import { parseStreamingJson } from "@earendil-works/pi-ai/utils/json-parse";
import { mcpToolLabel, prettyMcpResultText } from "@/lib/mcp-tool-display";
import { streamRateKey, streamRateStart, streamTokensPerSecond, type StreamRateStart } from "@/lib/stream-token-rate";
import { formatNoticeTokens, getTranscriptNotices } from "@/lib/transcript-notices";
import { TRANSCRIPT_NOTICE_WARNING_COLOR, transcriptNoticeText } from "@/components/TranscriptNotices";
import type {
  AgentMessage,
  UserMessage,
  AssistantMessage,
  CustomMessage,
  ToolResultMessage,
  BashExecutionMessage,
  AssistantContentBlock,
  TextContent,
  ImageContent,
  ToolCallContent,
  ThinkingContent,
} from "@/lib/types";
import { isRecord } from "@/lib/is-record";
import { errorMessage } from "@/lib/errors";

/** 将 provider/id 对应的配置展示名投影到消息元信息，保留响应模型作为回退。 */
export function getModelDisplayName(provider: string, responseModel: string, modelNames?: Record<string, string>): string {
  const providerName = provider.toLowerCase();
  const responseName = responseModel.toLowerCase();
  const configured = Object.entries(modelNames ?? {}).flatMap(([key, name]) => {
    const separator = key.indexOf(":");
    return separator > 0 && key.slice(0, separator).toLowerCase() === providerName
      ? [{ id: key.slice(separator + 1).toLowerCase(), name }]
      : [];
  });
  return configured.find((model) => model.id === responseName)?.name
    ?? configured.find((model) => responseName.endsWith(`/${model.id}`))?.name
    ?? Object.entries(modelNames ?? {}).find(([key]) => key.toLowerCase() === responseName)?.[1]
    ?? `${provider}/${responseModel}`;
}

const MAX_THINKING_CACHE_ENTRIES = 100;
const thinkingContentCache = new Map<string, Promise<string>>();
const MAX_DEFERRED_CONTENT_ENTRIES = 100;
const deferredContentCache = new Map<string, Promise<unknown>>();
const MAX_MARKDOWN_CHARS = 100_000;
const CJK_PATTERN = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{2fa1f}\uac00-\ud7af]/u;

interface TokenEstimateCacheEntry {
  text: string;
  tokens: number;
}

async function loadDeferredContent(url: string): Promise<unknown> {
  let pending = deferredContentCache.get(url);
  if (!pending) {
    pending = fetch(url).then(async (response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return (await response.json() as { value: unknown }).value;
    }).catch((error) => {
      deferredContentCache.delete(url);
      throw error;
    });
    deferredContentCache.set(url, pending);
    // 按需加载的图片/附件地址可以很多，不设上限会一直留在页面里。
    if (deferredContentCache.size > MAX_DEFERRED_CONTENT_ENTRIES) {
      for (const stale of deferredContentCache.keys()) {
        if (deferredContentCache.size <= MAX_DEFERRED_CONTENT_ENTRIES) break;
        if (stale !== url) deferredContentCache.delete(stale);
      }
    }
  }
  return pending;
}

/** 编辑技能消息时只替换展开文字，保留图片等非文字内容。 */
export function replaceUserMessageText(message: UserMessage, text: string): UserMessage {
  return { ...message, content: typeof message.content === "string" ? text
    : [{ type: "text", text }, ...message.content.filter((block) => block.type !== "text")] };
}

function estimateTokens(text: string): number {
  let cjk = 0;
  let rest = 0;
  for (const character of text) {
    if (CJK_PATTERN.test(character)) cjk++;
    else rest++;
  }
  return cjk + rest / 4;
}

export function getTokenEstimateText(block: AssistantContentBlock): string | null {
  if (block.type === "text") return block.text;
  if (block.type === "thinking") return block.thinking;
  if (block.type === "toolCall") return block.rawInput ?? JSON.stringify(block.input ?? {});
  return null;
}

function estimateUpdatedTokens(previous: TokenEstimateCacheEntry | undefined, text: string): number {
  if (!previous || !text.startsWith(previous.text)) return estimateTokens(text);
  let baseTokens = previous.tokens;
  let suffixStart = previous.text.length;
  if (
    suffixStart > 0
    && suffixStart < text.length
    && previous.text.charCodeAt(suffixStart - 1) >= 0xd800
    && previous.text.charCodeAt(suffixStart - 1) <= 0xdbff
    && text.charCodeAt(suffixStart) >= 0xdc00
    && text.charCodeAt(suffixStart) <= 0xdfff
  ) {
    baseTokens -= 1 / 4;
    suffixStart--;
  }
  return baseTokens + estimateTokens(text.slice(suffixStart));
}

function formatMessageBytes(size: number): string {
  if (size >= 1_000_000) return `${(size / 1_000_000).toFixed(1)} MB`;
  if (size >= 1_000) return `${Math.round(size / 1_000)} KB`;
  return `${size} B`;
}

/**
 * MarkdownBody with an oversized-content guard: huge messages render as a
 * click-to-reveal plain-text <pre> instead of running the markdown pipeline.
 * `maxHeight` caps whichever of the two renders, scrolling inside it, so a
 * caller that caps its text never wraps a second scroll area around the
 * revealed <pre>'s own.
 */
function SafeMarkdownBody({ children, className, maxHeight, ...props }: React.ComponentProps<typeof MarkdownBody> & { maxHeight?: number }) {
  const { t } = useI18n();
  const [showRaw, setShowRaw] = useState(false);
  if (children.length <= MAX_MARKDOWN_CHARS) {
    const body = <MarkdownBody className={className} {...props}>{children}</MarkdownBody>;
    return maxHeight === undefined ? body : <div style={{ maxHeight, overflowY: "auto", minWidth: 0 }}>{body}</div>;
  }
  if (!showRaw) {
    return (
      <button type="button" onClick={() => setShowRaw(true)} style={{ display: "block", width: "100%", margin: "4px 0", padding: "7px 10px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-panel)", color: "var(--text-muted)", cursor: "pointer", fontSize: 12, textAlign: "left" }}>
        {t("i18n.largeMessageReveal", { size: formatMessageBytes(children.length) })}
      </button>
    );
  }
  return (
    <div className={className} style={{ maxHeight: maxHeight ?? 420, overflow: "auto", fontSize: "calc(12px + var(--chat-font-size-offset, 0px))", lineHeight: 1.5 }}>
      <pre style={{ margin: 0, padding: "8px 10px", whiteSpace: "pre-wrap", wordBreak: "break-word", fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}>{children}</pre>
    </div>
  );
}

function downloadTextFile(content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "prompt.txt";
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

// Cap the user's text so an abnormally long message does not push the
// conversation off screen (#419); overflow scrolls inside that text. The cap
// sits on each piece of text, not the bubble: a quoted session and an expanded
// skill cap themselves, and one scroll area inside another left two scrollbars.
const USER_TEXT_MAX_HEIGHT = 300;

function loadThinkingContent(sessionId: string, entryId: string, blockIndex: number): Promise<string> {
  const key = `${sessionId}:${entryId}:${blockIndex}`;
  const cached = thinkingContentCache.get(key);
  if (cached) {
    thinkingContentCache.delete(key);
    thinkingContentCache.set(key, cached);
    return cached;
  }

  const request = fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(entryId)}/thinking?blockIndex=${blockIndex}`,
  ).then(async (response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json() as { thinking?: unknown };
    if (typeof data.thinking !== "string") throw new Error("Invalid thinking response");
    return data.thinking;
  }).catch((error) => {
    thinkingContentCache.delete(key);
    throw error;
  });

  thinkingContentCache.set(key, request);
  if (thinkingContentCache.size > MAX_THINKING_CACHE_ENTRIES) {
    const oldestKey = thinkingContentCache.keys().next().value;
    if (oldestKey) thinkingContentCache.delete(oldestKey);
  }
  return request;
}

interface Props {
  message: AgentMessage;
  isStreaming?: boolean;
  toolResults?: Map<string, ToolResultMessage>;
  modelNames?: Record<string, string>;
  cwd?: string;
  onOpenFile?: (filePath: string, target?: FileLinkTarget | number) => void;
  onOpenSubagent?: (sessionId: string, label: string) => void;
  entryId?: string;
  searchBlockIndex?: number;
  onFork?: (entryId: string, draft?: ChatDraft) => void;
  /** The entry "New session" forks from while `entryId` is unknown: a user message sent during the run (#1746). */
  forkEntryId?: string;
  forking?: boolean;
  onEditContent?: (message: UserMessage, entryId: string) => void;
  onCancelEdit?: () => void;
  isEditing?: boolean;
  showTimestamp?: boolean;
  prevTimestamp?: number;
  sessionId?: string;
  writtenFiles?: WrittenFile[];
  visibleBlockOffset?: number;
  visibleBlockLimit?: number;
  hiddenProcessBlockCount?: number;
  /** 本轮总耗时；没有过程详情的最终答复在用量行显示。 */
  turnDurationMs?: number;
  /** Running tool calls' clocks, for the cards still waiting for their result message. */
  toolClocks?: ToolClocks;
  onCompact?: () => void;
  isCompacting?: boolean;
  compactError?: string | null;
  /** 本轮最终回答：给顶层标题打标记，右侧大纲跳转靠它定位到正确的那一段。 */
  markAnswerHeadings?: boolean;
  /** 任务返回的消息由外部控制展开（ChatWindow 折叠任务触发的那一轮）；不传时组件自己管。 */
  taskReturnExpanded?: boolean;
  onToggleTaskReturn?: () => void;
  /** 独立任务行也接收定位信号，不依赖所在回合能否整轮折叠。 */
  taskReturnRevealToken?: unknown;
  /**
   * 这一条是否画模型行（模型名 + 时间）。同轮只由一条消息带模型行，其余过程消息不画，
   * 免得每两张卡之间都夹一次模型名。
   */
  showModelLine?: boolean;
  /** 页脚（用量数字 + 复制/新会话动作）只在回合末尾出现。 */
  showFooter?: boolean;
  /** 同轮相邻消息用 8px 间距，和消息内的块间距一致；回合末尾仍是 16px。 */
  tightGap?: boolean;
}
function haveSameRelevantToolEntries<T>(
  message: AgentMessage,
  previous: ReadonlyMap<string, T> | undefined,
  next: ReadonlyMap<string, T> | undefined,
): boolean {
  if (previous === next || message.role !== "assistant") return true;
  for (const block of (message as AssistantMessage).content ?? []) {
    if (block.type === "toolCall" && previous?.get(block.toolCallId) !== next?.get(block.toolCallId)) {
      return false;
    }
  }
  return true;
}

export const MessageView = memo(function MessageView({ message, isStreaming, toolResults, toolClocks, modelNames, cwd, onOpenFile, onOpenSubagent, entryId, searchBlockIndex, onFork, forkEntryId, forking, onEditContent, onCancelEdit, isEditing, showTimestamp, prevTimestamp, sessionId, writtenFiles, visibleBlockOffset, visibleBlockLimit, hiddenProcessBlockCount, turnDurationMs, onCompact, isCompacting, compactError, markAnswerHeadings, taskReturnExpanded, onToggleTaskReturn, taskReturnRevealToken, showModelLine, showFooter, tightGap }: Props) {
  // display:false 的自定义消息只给模型看，pi TUI 不渲染（#1043）。
  if (isHiddenCustomMessage(message)) return null;
  if (message.role === "user") {
    return <UserMessageView message={message as UserMessage} cwd={cwd} onOpenFile={onOpenFile} entryId={entryId} onFork={onFork} forkEntryId={entryId ?? forkEntryId} forking={forking} onEditContent={onEditContent} onCancelEdit={onCancelEdit} isEditing={isEditing} />;
  }
  if (message.role === "assistant") {
    return <AssistantMessageView message={message as AssistantMessage} isStreaming={isStreaming} toolResults={toolResults} toolClocks={toolClocks} modelNames={modelNames} cwd={cwd} onOpenFile={onOpenFile} onOpenSubagent={onOpenSubagent} showTimestamp={showTimestamp} prevTimestamp={prevTimestamp} sessionId={sessionId} entryId={entryId} searchBlockIndex={searchBlockIndex} onFork={onFork} forking={forking} writtenFiles={writtenFiles} visibleBlockOffset={visibleBlockOffset} visibleBlockLimit={visibleBlockLimit} hiddenProcessBlockCount={hiddenProcessBlockCount} turnDurationMs={turnDurationMs} onCompact={onCompact} isCompacting={isCompacting} compactError={compactError} markAnswerHeadings={markAnswerHeadings} showModelLine={showModelLine} showFooter={showFooter} tightGap={tightGap} />;
  }
  if (message.role === "toolResult") {
    // Rendered inline under its toolCall — skip standalone rendering if paired
    return null;
  }
  if (message.role === "custom") {
    if ((message as CustomMessage).customType === "compaction") {
      return <CompactionMessageView message={message as CustomMessage} />;
    }
    const taskReturn = taskReturnExpanded === undefined || !onToggleTaskReturn ? undefined : { expanded: taskReturnExpanded, onToggle: onToggleTaskReturn };
    return <CustomMessageView message={message as CustomMessage} cwd={cwd} onOpenFile={onOpenFile} taskReturn={taskReturn} revealToken={taskReturnRevealToken} />;
  }
  if (message.role === "bashExecution") {
    return <BashExecutionView message={message as BashExecutionMessage} sessionId={sessionId} />;
  }
  return null;
}, (prev, next) => {
  return prev.message === next.message
    && prev.isStreaming === next.isStreaming
    && haveSameRelevantToolEntries(prev.message, prev.toolResults, next.toolResults)
    && haveSameRelevantToolEntries(prev.message, prev.toolClocks, next.toolClocks)
    && prev.modelNames === next.modelNames
    && prev.cwd === next.cwd
    && prev.onOpenFile === next.onOpenFile
    && prev.onOpenSubagent === next.onOpenSubagent
    && prev.entryId === next.entryId
    && prev.searchBlockIndex === next.searchBlockIndex
    && prev.onFork === next.onFork
    && prev.forkEntryId === next.forkEntryId
    && prev.forking === next.forking
    && prev.onEditContent === next.onEditContent
    && prev.onCancelEdit === next.onCancelEdit
    && prev.isEditing === next.isEditing
    && prev.showTimestamp === next.showTimestamp
    && prev.prevTimestamp === next.prevTimestamp
    && prev.turnDurationMs === next.turnDurationMs
    && prev.sessionId === next.sessionId
    && prev.writtenFiles === next.writtenFiles
    && prev.visibleBlockOffset === next.visibleBlockOffset
    && prev.visibleBlockLimit === next.visibleBlockLimit
    && prev.hiddenProcessBlockCount === next.hiddenProcessBlockCount
    && prev.onCompact === next.onCompact
    && prev.isCompacting === next.isCompacting
    && prev.compactError === next.compactError
    && prev.markAnswerHeadings === next.markAnswerHeadings
    && prev.taskReturnExpanded === next.taskReturnExpanded
    && prev.onToggleTaskReturn === next.onToggleTaskReturn
    && prev.taskReturnRevealToken === next.taskReturnRevealToken
    && prev.showModelLine === next.showModelLine
    && prev.showFooter === next.showFooter
    && prev.tightGap === next.tightGap;
});

function UserMessageView({ message, cwd, onOpenFile, entryId, onFork, forkEntryId, forking, onEditContent, onCancelEdit, isEditing }: {
  message: UserMessage;
  cwd?: string;
  onOpenFile?: (filePath: string, target?: FileLinkTarget | number) => void;
  entryId?: string;
  onFork?: (entryId: string, draft?: ChatDraft) => void;
  forkEntryId?: string;
  forking?: boolean;
  onEditContent?: (message: UserMessage, entryId: string) => void;
  onCancelEdit?: () => void;
  isEditing?: boolean;
}) {
  const { t } = useI18n();
  const [hovered, setHovered] = useState(false);
  // 触屏没有 hover：按一下这条消息也要能把动作栏叫出来。
  const reveal = useMessageActionsReveal(hovered, setHovered);
  const [copied, setCopied] = useState(false);
  const [longMessageExpanded, setLongMessageExpanded] = useState(false);
  const [deferredContent, setDeferredContent] = useState<string | null>(null);
  const [deferredError, setDeferredError] = useState<string | null>(null);
  const deferredUrl = typeof message.content === "string"
    ? undefined
    : message.content.find((block): block is TextContent => block.type === "text" && Boolean(block.deferredUrl))?.deferredUrl;

  // 只统一引用以外的换行。引用内任一字符变动都会使 body-length 的边界失效。
  const rawContent = (
    typeof message.content === "string"
      ? message.content
      : message.content
          .filter((b): b is TextContent => b.type === "text")
          .map((b) => b.text)
          .join("\n")
  );
  const content = useMemo(() => mapOutsideSessionReferences(rawContent, (text) => text.replace(/\r\n?/g, "\n")), [rawContent]);
  const skill = useMemo(() => parseSkillExpansion(content), [content]);
  const commandText = skill ? skillExpansionToCommand(content) : null;
  const skillMessage = useMemo(() => {
    let hasSkills = false;
    const displayText = mapOutsideSessionReferences(content, (text) => {
      const parsed = parseSkillMessage(text);
      if (parsed) hasSkills = true;
      return parsed?.displayText ?? text;
    });
    return hasSkills ? { displayText } : null;
  }, [content]);
  const displayContent = deferredContent ?? skillMessage?.displayText ?? content;
  const skillCommand = commandText ?? skillMessage?.displayText ?? null;
  const longMessageStats = getLongUserMessageStats(displayContent);

  const displayableImages = getMessageImages(message.content);
  const segmentsText = deferredContent ?? (skill ? skill.args : displayContent);
  // 先按原始长度分块，再处理各块的显示换行；raw 留给复制和引用身份判断。
  const segments = useMemo(() => splitSessionReferences(segmentsText).map((segment) => segment.kind === "reference"
    ? { ...segment, body: segment.body.replace(/\r\n?/g, "\n") }
    : { ...segment, text: segment.text.replace(/\r\n?/g, "\n") }), [segmentsText]);

  const time = formatTime(message.timestamp);
  const canFork = !!forkEntryId && !!onFork;
  const canEdit = !!entryId && !!onEditContent;
  const canCancelEdit = !!isEditing && !!onCancelEdit;
  // 技能展开消息编辑回斜杠命令，保留原消息的图片。
  const editTarget = skillCommand ? replaceUserMessageText(message, skillCommand) : message;

  if (!displayContent && displayableImages.length === 0) return null;
  const copyContent = () => {
    copyText(skillCommand ?? content).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }, () => {});
  };
  const loadDeferred = () => {
    if (!deferredUrl) return;
    setDeferredError(null);
    void loadDeferredContent(deferredUrl).then((value) => {
      if (typeof value === "string") setDeferredContent(value);
      else throw new Error("Invalid deferred content");
    }).catch((error) => setDeferredError(String(error)));
  };
  const actions: MessageAction[] = [
    {
      key: "copy",
      label: copied ? t("i18n.copied") : t("i18n.copy"),
      title: t("i18n.copyMessage"),
      onClick: copyContent,
      active: copied,
      icon: <CopyActionIcon copied={copied} />,
    },
    ...(canFork ? [createForkAction({
      creating: !!forking,
      creatingLabel: t("i18n.creating"),
      creatingTitle: t("i18n.creatingSession"),
      label: t("i18n.newSession"),
      title: t("i18n.newSessionTitle"),
      onClick: () => onFork!(forkEntryId!, createDraftFromUserMessage(editTarget)),
    })] : []),
  ];
  if (canCancelEdit) actions.push({
    key: "cancel-edit", label: t("i18n.cancel"), title: t("i18n.cancel"),
    onClick: onCancelEdit!, active: true,
    icon: <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M6 6l12 12M18 6L6 18" /></svg>,
  });
  else if (canEdit) actions.push({
    key: "edit", label: t("i18n.editFromHere"), title: t("i18n.editFromHereTitle"),
    onClick: () => onEditContent!(editTarget, entryId!),
    icon: <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><polyline points="15 10 20 15 15 20" /><path d="M4 4v7a4 4 0 0 0 4 4h12" /></svg>,
  });
  return (
    <div
      ref={reveal.ref}
      style={{ marginBottom: 16, display: "flex", flexDirection: "column", alignItems: "flex-end" }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onPointerDown={reveal.onPointerDown}
    >
      <div style={{ display: "flex", alignItems: "flex-end", gap: 6, maxWidth: "85%" }}>
        <div
          style={{
            flex: 1,
            minWidth: 0,
            background: isEditing ? "color-mix(in srgb, var(--accent) 14%, var(--user-bg))" : "var(--user-bg)",
            border: isEditing ? "1px solid color-mix(in srgb, var(--accent) 62%, var(--user-bg))" : "1px solid rgba(59,130,246,0.2)",
            boxShadow: isEditing ? "0 0 0 2px color-mix(in srgb, var(--accent) 16%, transparent)" : undefined,
            borderRadius: 12,
            padding: "8px 12px",
            fontSize: "calc(14px + var(--chat-font-size-offset, 0px))",
            lineHeight: 1.6,
            color: "var(--text)",
            wordBreak: "break-word",
          }}
        >
          {displayableImages.length > 0 && (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: content ? 8 : 0 }}>
              {displayableImages.map((image, index) => (
                <MessageImage key={index} image={image} variant="user" />
              ))}
            </div>
          )}
          {skill && (
            <ExpandableBlock
              label={t("chat.skillBlock")}
              title={<span style={{ ...EXPANDABLE_TITLE_STYLE, color: "var(--text)" }}>{skill.name}</span>}
            >
              <MarkdownBody className="markdown-user-message" keepLineBreaks cwd={cwd} onOpenFile={onOpenFile}>{skill.content}</MarkdownBody>
            </ExpandableBlock>
          )}
          {segmentsText && longMessageStats.compact && !segments.some((segment) => segment.kind === "reference") ? (
            <div style={{ minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 9, minHeight: 34 }}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0, color: "var(--text-muted)" }}>
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
                  <path d="M14 2v6h6" />
                  <path d="M8 13h8M8 17h6" />
                </svg>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontFamily: "var(--font-mono)", fontSize: 12, fontWeight: 600 }}>prompt.txt</div>
                  <div style={{ color: "var(--text-dim)", fontSize: 11 }}>
                    {t("chat.longMessageStats", {
                      characters: longMessageStats.characters.toLocaleString(),
                      lines: longMessageStats.lines.toLocaleString(),
                    })}
                  </div>
                </div>
                <button type="button" onClick={() => setLongMessageExpanded((expanded) => !expanded)} style={{ padding: "3px 7px", border: "none", background: "none", color: "var(--accent)", cursor: "pointer", fontSize: 11, whiteSpace: "nowrap" }}>
                  {t(longMessageExpanded ? "chat.collapseLongMessage" : "chat.viewLongMessage")}
                </button>
                <button type="button" onClick={copyContent} title={t("i18n.copyMessage")} aria-label={t("i18n.copyMessage")} style={{ display: "flex", width: 26, height: 26, alignItems: "center", justifyContent: "center", padding: 0, border: "none", background: "none", color: copied ? "var(--accent)" : "var(--text-muted)", cursor: "pointer" }}>
                  {copied ? (
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 12 4 4L19 6" /></svg>
                  ) : (
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
                  )}
                </button>
                <button type="button" onClick={() => downloadTextFile(segmentsText)} title={t("i18n.downloadFile")} aria-label={t("i18n.downloadFile")} style={{ display: "flex", width: 26, height: 26, alignItems: "center", justifyContent: "center", padding: 0, border: "none", background: "none", color: "var(--text-muted)", cursor: "pointer" }}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 3v12" /><path d="m7 10 5 5 5-5" /><path d="M5 21h14" />
                  </svg>
                </button>
              </div>
              {longMessageExpanded && (
                <pre style={{ maxHeight: 420, margin: "8px 0 0", paddingTop: 8, overflow: "auto", borderTop: "1px solid rgba(59,130,246,0.16)", whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontFamily: "var(--font-mono)", fontSize: 12, lineHeight: 1.55 }}>
                  {segmentsText}
                </pre>
              )}
            </div>
          ) : segments.length > 0 ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
              {segments.map((segment, index) => (
                segment.kind === "reference"
                  ? <SessionReferenceBlock key={`reference-${index}`} reference={segment} />
                  : <SafeMarkdownBody key={`text-${index}`} className="markdown-user-message" maxHeight={USER_TEXT_MAX_HEIGHT} keepLineBreaks cwd={cwd} onOpenFile={onOpenFile}>{segment.text}</SafeMarkdownBody>
              ))}
            </div>
          ) : null}
          {deferredUrl && deferredContent === null && (
            <button type="button" onClick={loadDeferred} style={{ marginTop: 7, padding: 0, border: 0, background: "none", color: "var(--accent)", cursor: "pointer", fontSize: 11 }}>
              {t("chat.viewLongMessage")}
            </button>
          )}
          {deferredError && <div style={{ marginTop: 6, color: "#ef4444", fontSize: 11 }}>{deferredError}</div>}
        </div>

      </div>

      {/* Bottom row: shared actions + timestamp */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 6, marginTop: 3 }}>
        <MessageActions actions={actions} visible={hovered || !!forking || canCancelEdit} />
        {time && <span style={{ flexShrink: 0, fontSize: 10, color: "var(--text-dim)", whiteSpace: "nowrap" }}>{time}</span>}
      </div>
    </div>
  );
}

/**
 * 流式期间的实时指标：估算的 token 数与吐字速度。放在回复页脚里，不再单独占一行；
 * 行高与数字宽度必须稳定，否则每个流片段都会把下面的内容顶一下（#1566，e2e/streaming-metrics.mjs）。
 */
export function StreamingMetrics({ estimatedTokens, tps }: { estimatedTokens: number; tps: number | null }) {
  const { t } = useI18n();
  const background = tps != null ? (tps >= 50 ? "#53b3cb" : tps >= 30 ? "#9bc53d" : tps >= 15 ? "#f9c22e" : "#e01a4f") : undefined;
  // 与旧模型行同样预留「一行 + 2px」：速度徽标出现或消失时脚注行高不变。
  return (
    <span
      data-streaming-metrics=""
      style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0, minHeight: "calc(1.5em + 2px)", whiteSpace: "nowrap", color: "var(--text)", fontSize: 11, lineHeight: 1.5, fontVariantNumeric: "tabular-nums" }}
      title={t("i18n.estimatedTokens")}
    >
      <span style={{ display: "inline-flex", alignItems: "center", gap: 2, fontWeight: 400 }}>
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <line x1="5" y1="1.5" x2="5" y2="8.5" /><polyline points="2 6 5 8.5 8 6" />
        </svg>
        <span>{Math.round(estimatedTokens)}</span>
      </span>
      {tps != null && (
        // Room for `99.9 t/s` plus a pixel of glyph rounding; a faster rate widens it.
        <span style={{ padding: "1px 6px", minWidth: "calc(8ch + 1px)", boxSizing: "content-box", textAlign: "center", borderRadius: 4, background, color: "#fff", fontWeight: 400 }}>
          {tps.toFixed(1)} t/s
        </span>
      )}
    </span>
  );
}
function AssistantMessageView({
  message,
  isStreaming,
  toolResults,
  toolClocks,
  modelNames,
  cwd,
  onOpenFile,
  onOpenSubagent,
  showTimestamp,
  prevTimestamp,
  sessionId,
  entryId,
  searchBlockIndex,
  onFork,
  forking,
  writtenFiles,
  visibleBlockOffset = 0,
  visibleBlockLimit,
  hiddenProcessBlockCount = 0,
  turnDurationMs,
  onCompact,
  isCompacting,
  compactError,
  markAnswerHeadings,
  showModelLine = true,
  showFooter = true,
  tightGap = false,
}: {
  message: AssistantMessage;
  isStreaming?: boolean;
  toolResults?: Map<string, ToolResultMessage>;
  toolClocks?: ToolClocks;
  modelNames?: Record<string, string>;
  cwd?: string;
  onOpenFile?: (filePath: string, target?: FileLinkTarget | number) => void;
  onOpenSubagent?: (sessionId: string, label: string) => void;
  showTimestamp?: boolean;
  prevTimestamp?: number;
  sessionId?: string;
  entryId?: string;
  searchBlockIndex?: number;
  onFork?: (entryId: string, draft?: ChatDraft) => void;
  forking?: boolean;
  writtenFiles?: WrittenFile[];
  visibleBlockOffset?: number;
  visibleBlockLimit?: number;
  hiddenProcessBlockCount?: number;
  turnDurationMs?: number;
  onCompact?: () => void;
  isCompacting?: boolean;
  compactError?: string | null;
  markAnswerHeadings?: boolean;
  showModelLine?: boolean;
  showFooter?: boolean;
  tightGap?: boolean;
}) {
  const { t } = useI18n();
  const time = showTimestamp && !isStreaming ? formatTime(message.timestamp) : null;
  const allBlockItems = (message.content ?? [])
    .map((block, originalIndex) => ({ block, originalIndex }))
    .filter(({ block }) => isDisplayableAssistantBlock(block, { isStreaming }));
  const sliceStart = Math.max(0, visibleBlockOffset);
  const sliceEnd = visibleBlockLimit !== undefined ? sliceStart + Math.max(0, visibleBlockLimit) : undefined;
  const slicedBlockItems = allBlockItems.slice(sliceStart, sliceEnd);
  let remainingHidden = hiddenProcessBlockCount;
  // 只跳过较早的过程块，保留正文所在的位置和原始块索引。
  const blockItems = remainingHidden === 0 ? slicedBlockItems : slicedBlockItems.filter(({ block }) => {
    if (remainingHidden === 0 || isAssistantBodyBlock(block)) return true;
    remainingHidden -= 1;
    return false;
  });
  const allBlocks = allBlockItems.map(({ block }) => block);
  const blocks = blockItems.map(({ block }) => block);
  // 流式的那一块思考（消息的最后一个块）在框内限高滚动，其余块保持折叠预览。
  const lastBlockOriginalIndex = blockItems.length > 0 ? blockItems[blockItems.length - 1].originalIndex : -1;
  const providerError = getAssistantErrorMessage(message, { isStreaming });
  const aborted = isAssistantAborted(message, { isStreaming });
  const truncated = isAssistantTruncated(message, { isStreaming });
  const unansweredTruncation = truncated && !hasAssistantAnswer(message);
  const [hovered, setHovered] = useState(false);
  // 触屏没有 hover：按一下这条消息也要能把动作栏叫出来。
  const reveal = useMessageActionsReveal(hovered, setHovered);
  const [copied, setCopied] = useState(false);
  const streamStartRef = useRef<StreamRateStart | null>(null);
  const rateKey = streamRateKey(message);
  const streamRateKeyRef = useRef(rateKey);
  streamRateKeyRef.current = rateKey;
  const [tps, setTps] = useState<number | null>(null);
  const blockItemsRef = useRef(allBlockItems);
  blockItemsRef.current = allBlockItems;
  const tokenEstimateCacheRef = useRef<Map<number, TokenEstimateCacheEntry>>(new Map());
  const estimatedTokens = useMemo(() => {
    if (!isStreaming) {
      tokenEstimateCacheRef.current = new Map();
      return 0;
    }
    const nextCache = new Map<number, TokenEstimateCacheEntry>();
    let total = 0;
    for (const { block, originalIndex } of allBlockItems) {
      const text = getTokenEstimateText(block);
      if (text === null) continue;
      const tokens = estimateUpdatedTokens(tokenEstimateCacheRef.current.get(originalIndex), text);
      nextCache.set(originalIndex, { text, tokens });
      total += tokens;
    }
    tokenEstimateCacheRef.current = nextCache;
    return total;
  }, [allBlockItems, isStreaming]);
  const estimatedTokensRef = useRef(estimatedTokens);
  estimatedTokensRef.current = estimatedTokens;

  // Streaming-based timing for thinking blocks
  const blockStartTimesRef = useRef<Map<number, number>>(new Map());
  const [streamingDurations, setStreamingDurations] = useState<Map<number, number>>(new Map());

  // Thinking duration of a completed message: the whole response's generation time, which pi
  // records since 1.1 (`durationMs`, from the request's start). Older messages only have
  // timestamps: the time since the previous message.
  const messageDurationMs = message.role === "assistant" ? recordedMs(message.durationMs) : undefined;
  const thinkingDurationFromFile = useMemo<number | undefined>(() => {
    const ms = messageDurationMs ?? (message.timestamp && prevTimestamp ? message.timestamp - prevTimestamp : undefined);
    if (ms === undefined) return undefined;
    const secs = Math.round(ms / 1000);
    return secs > 0 ? secs : undefined;
  }, [messageDurationMs, message.timestamp, prevTimestamp]);

  // SDK 的已完成耗时仅作历史回退；实时进度不能拿部分输出的 timestamp 推算结束时间。
  const toolCallDurations = useMemo<Map<string, number>>(() => {
    const map = new Map<string, number>();
    for (const [callId, result] of toolResults ?? []) {
      const ms = recordedDurationMs(result.toolTiming?.durationMs) ?? recordedMs(result.durationMs);
      if (ms !== undefined) map.set(callId, ms);
    }
    return map;
  }, [toolResults]);

  const textContent = allBlocks
    .filter((b): b is TextContent => b.type === "text")
    .map((b) => b.text)
    .join("\n");

  // 时间和中止标记常驻；用量、费用与本轮耗时在悬停或聚焦时出现，保持原位置不跳动。
  const usageStats = message.usage ? formatUsage(message.usage) : [];
  const statusStats: StatPart[] = aborted ? [{ text: t("chat.operationAborted"), color: "#ef4444" }] : [];
  if (turnDurationMs !== undefined) {
    if (usageStats.length > 0) usageStats.push({ text: "·" });
    const time = formatTurnDuration(turnDurationMs);
    usageStats.push(formatDurationPart(t("chat.turnDuration", { time }), time));
  }

  const copyContent = () => {
    // A refused copy is silent: no "Copied", and the rejection is handled
    // so it never surfaces as an unhandled one (lib/clipboard.ts).
    copyText(stripAnsi(textContent)).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }, () => {});
  };

  const toolCallsComplete = allBlocks.every((block) => block.type !== "toolCall" || toolResults?.has(block.toolCallId));
  const canFork = !!entryId && !!onFork && !isStreaming && toolCallsComplete;

  useEffect(() => {
    if (!isStreaming) {
      // Finalise any un-finished thinking block durations on stream end
      const now = new Date().getTime();
      setStreamingDurations((prev: Map<number, number>) => {
        const next = new Map(prev);
        for (const [idx, start] of blockStartTimesRef.current) {
          if (!next.has(idx)) next.set(idx, Math.round((now - start) / 1000));
        }
        return next;
      });
      streamStartRef.current = null;
      setTps(null);
      return;
    }
    const tick = () => {
      const items = blockItemsRef.current;
      const now = Date.now();

      // Record start time for each block the first time we see it
      items.forEach(({ originalIndex }) => {
        if (!blockStartTimesRef.current.has(originalIndex)) blockStartTimesRef.current.set(originalIndex, now);
      });

      // When a non-last block has a successor already started, finalise its duration
      setStreamingDurations((prev: Map<number, number>) => {
        let changed = false;
        const next = new Map(prev);
        for (let i = 0; i < items.length - 1; i++) {
          const originalIndex = items[i].originalIndex;
          const nextOriginalIndex = items[i + 1].originalIndex;
          if (!next.has(originalIndex) && blockStartTimesRef.current.has(originalIndex)) {
            const start = blockStartTimesRef.current.get(originalIndex)!;
            const nextStart = blockStartTimesRef.current.get(nextOriginalIndex) ?? now;
            next.set(originalIndex, Math.round((nextStart - start) / 1000));
            changed = true;
          }
        }
        return changed ? next : prev;
      });

      const tokens = estimatedTokensRef.current;
      if (tokens === 0) return;
      streamStartRef.current ??= streamRateStart(streamRateKeyRef.current, tokens, now);
      const rate = streamTokensPerSecond(streamStartRef.current, tokens, now);
      if (rate !== null) setTps(rate);
    };
    const id = setInterval(tick, 300);
    return () => clearInterval(id);
  }, [isStreaming]);

  const actions: MessageAction[] = [
    ...(textContent && !isStreaming ? [{
      key: "copy",
      label: copied ? t("i18n.copied") : t("i18n.copy"),
      title: t("i18n.copyMessage"),
      onClick: copyContent,
      active: copied,
      icon: <CopyActionIcon copied={copied} />,
    }] : []),
    ...(canFork ? [createForkAction({
      creating: !!forking,
      creatingLabel: t("i18n.creating"),
      creatingTitle: t("i18n.creatingSession"),
      label: t("i18n.newSession"),
      title: t("i18n.newSessionTitle"),
      onClick: () => onFork!(entryId!),
    })] : []),
  ];
  // 触屏长按这条回答：底部操作表（模型、用量与复制/新会话），页脚在触屏上只留时间。
  const [actionSheetOpen, setActionSheetOpen] = useState(false);
  const longPress = useMessageLongPress(!isStreaming && actions.length > 0, () => setActionSheetOpen(true));
  if (blocks.length === 0 && !isStreaming && !providerError && !truncated && !aborted) return null;

  // 输出期间模型名与实时速度一起常驻；结束后恢复悬停显示。
  const modelLabel = message.provider ? getModelDisplayName(message.provider, message.model, modelNames) : undefined;
  const usageText = [...statusStats, ...usageStats].map((part) => `${part.before ?? ""}${part.text}${part.after ?? ""}`).join(" ").trim();
  return (
    <div
      ref={reveal.ref}
      data-message-role="assistant"
      className="assistant-message"
      data-entry-id={entryId}
      style={{ marginBottom: tightGap ? 8 : 16 }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onPointerDown={(event) => {
        reveal.onPointerDown(event);
        longPress.onPointerDown(event);
      }}
      onContextMenu={longPress.onContextMenu}
    >
      {actionSheetOpen && (
        <SidebarMenu
          open
          anchor={null}
          sheet
          ariaLabel={t("chat.messageActionsSheet")}
          title={[modelLabel, time].filter(Boolean).join(" · ") || t("chat.messageActionsSheet")}
          items={[
            ...(usageText ? [{ type: "header" as const, id: "usage", label: usageText }] : []),
            ...actions.map((action) => ({
              type: "item" as const,
              id: action.key,
              label: action.key === "copy" ? t("i18n.copyMessage") : action.label,
              icon: action.icon,
              disabled: action.disabled,
              onSelect: action.onClick,
            })),
          ]}
          cancelLabel={t("sidebar.cancel")}
          onClose={() => setActionSheetOpen(false)}
        />
      )}
      {/* 模型名不再单独占一行：它跟着页脚走，悬停或聚焦这条回答时才出现（见下面的 showModelLine）。 */}
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {/* Not keyed by the entry id: a message of this run gets one when the file is
            read again, and its blocks keep their state across that read (#1184). */}
        {blockItems.map(({ block, originalIndex }) => (
          <BlockView key={originalIndex} block={block} searchTarget={originalIndex === searchBlockIndex} toolResults={toolResults} toolClocks={toolClocks} toolsNotRun={aborted || providerError !== null} isStreaming={isStreaming} liveBlock={isStreaming && originalIndex === lastBlockOriginalIndex} streamingDuration={streamingDurations.get(originalIndex) ?? (block.type === "thinking" ? thinkingDurationFromFile : undefined)} toolCallDurations={toolCallDurations} cwd={cwd} onOpenFile={onOpenFile} onOpenSubagent={onOpenSubagent} sessionId={sessionId} entryId={entryId} blockIndex={originalIndex} markAnswerHeadings={markAnswerHeadings} />
        ))}
      </div>

      {providerError && (
        <div
          role="alert"
          style={{
            marginTop: blocks.length > 0 ? 8 : 0,
            padding: "7px 10px",
            border: "1px solid rgba(239,68,68,0.3)",
            borderRadius: 6,
            background: "rgba(239,68,68,0.07)",
            color: "#ef4444",
            fontFamily: "var(--font-mono)",
            fontSize: 12,
            lineHeight: 1.5,
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }}
        >
          Error: {providerError}
        </div>
      )}

      {truncated && (
        <div
          role="alert"
          style={{
            marginTop: blocks.length > 0 || providerError ? 8 : 0,
            padding: "7px 10px",
            border: "1px solid rgba(234,179,8,0.3)",
            borderRadius: 6,
            background: "rgba(234,179,8,0.07)",
            color: "#ca8a04",
            fontFamily: "var(--font-mono)",
            fontSize: 12,
            lineHeight: 1.5,
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }}
        >
          {t(unansweredTruncation ? "chat.truncatedWithoutAnswer" : "chat.truncatedByOutputLimit")}
          {unansweredTruncation && onCompact && (
            <button
              type="button"
              onClick={onCompact}
              disabled={isCompacting}
              style={{
                display: "block",
                marginTop: 8,
                padding: "3px 8px",
                border: "1px solid currentColor",
                borderRadius: 5,
                background: "transparent",
                color: "inherit",
                cursor: isCompacting ? "default" : "pointer",
                font: "inherit",
              }}
            >
              {t(isCompacting ? "chat.compacting" : "chat.compactContext")}
            </button>
          )}
          {unansweredTruncation && compactError && (
            <div style={{ marginTop: 8, color: "#ef4444", whiteSpace: "pre-wrap" }}>{compactError}</div>
          )}
        </div>
      )}

      {writtenFiles && writtenFiles.length > 0 && (
        <TurnWrittenFiles files={writtenFiles} onOpenFile={onOpenFile} />
      )}

      {showFooter && (
        // 窄屏（320–390px）放不下一整行：允许换行，时间靠 marginLeft:auto 保持在最右，
        // 挤不下时它自己落到下一行的右端，而不是被聊天区的 overflow-x:hidden 裁掉。
        <div style={{
          display: "flex", flexWrap: "wrap", alignItems: "center", gap: "2px 8px", marginTop: 4, minWidth: 0,
        }}>
          {showModelLine && modelLabel && visibleBlockLimit === undefined && (
            // 模型名与速度在输出期间常驻；完成后恢复悬停显示。
            <span className={isStreaming ? "model-name is-streaming" : "model-name"} title={modelLabel} style={{ minWidth: 0, flexShrink: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 11, color: "var(--text-dim)" }}>
              {modelLabel}
            </span>
          )}
          {isStreaming && estimatedTokens > 0 && <StreamingMetrics estimatedTokens={estimatedTokens} tps={tps} />}
          {(statusStats.length > 0 || usageStats.length > 0) && !isStreaming && (
            // One item per count: a single space at 11px ran them together. The
            // spaces stay in the text for copying; the flex gap draws the room.
            <div style={{ display: "flex", flexWrap: "wrap", columnGap: 7, minWidth: 0, fontSize: 11, color: "var(--text-dim)", fontVariantNumeric: "tabular-nums" }}>
              {statusStats.map((part, index) => (
                <Fragment key={`status-${index}`}>{index > 0 && " "}<UsagePart part={part} /></Fragment>
              ))}
              {usageStats.length > 0 && (
                <span className="usage-numbers" style={{ display: "flex", flexWrap: "wrap", columnGap: 7, minWidth: 0 }}>
                  {usageStats.map((part, index) => (
                    <Fragment key={`usage-${index}`}>{index > 0 && " "}<UsagePart part={part} /></Fragment>
                  ))}
                </span>
              )}
            </div>
          )}
          <MessageActions actions={actions} visible={hovered || !!forking} />
          {time && !isStreaming && visibleBlockLimit === undefined && (
            <span className="message-time" style={{ marginLeft: "auto", flexShrink: 0, fontSize: 10, color: "var(--text-dim)", whiteSpace: "nowrap" }}>{time}</span>
          )}
        </div>
      )}
    </div>
  );
}

function BlockView({ block, searchTarget, toolResults, toolsNotRun, toolClocks, isStreaming, liveBlock, streamingDuration, toolCallDurations, cwd, onOpenFile, onOpenSubagent, sessionId, entryId, blockIndex, markAnswerHeadings }: { block: AssistantContentBlock; searchTarget?: boolean; toolResults?: Map<string, ToolResultMessage>; toolsNotRun?: boolean; toolClocks?: ToolClocks; isStreaming?: boolean; liveBlock?: boolean; streamingDuration?: number; toolCallDurations?: Map<string, number>; cwd?: string; onOpenFile?: (filePath: string, target?: FileLinkTarget | number) => void; onOpenSubagent?: (sessionId: string, label: string) => void; sessionId?: string; entryId?: string; blockIndex: number; markAnswerHeadings?: boolean }) {
  if (block.type === "text") {
    return <div data-search-target={searchTarget || undefined}><TextBlock block={block as TextContent} isStreaming={isStreaming} cwd={cwd} sessionId={sessionId} onOpenFile={onOpenFile} markAnswerHeadings={markAnswerHeadings} answerBlockIndex={blockIndex} /></div>;
  }
  if (block.type === "image") {
    return <ImageBlock block={block as ImageContent} />;
  }
  if (block.type === "thinking") {
    return <ThinkingBlock block={block as ThinkingContent} duration={streamingDuration} streaming={liveBlock} sessionId={sessionId} entryId={entryId} blockIndex={blockIndex} />;
  }
  if (block.type === "toolCall") {
    const tc = block as ToolCallContent;
    const result = toolResults?.get(tc.toolCallId);
    const duration = toolCallDurations?.get(tc.toolCallId);
    return <ToolCallBlock block={tc} result={result} notRun={toolsNotRun} duration={duration} clock={toolClocks?.get(tc.toolCallId)} onOpenSubagent={onOpenSubagent} cwd={cwd} />;
  }
  return null;
}

function TextBlock({ block, isStreaming, cwd, sessionId, onOpenFile, markAnswerHeadings, answerBlockIndex }: { block: TextContent; isStreaming?: boolean; cwd?: string; sessionId?: string; onOpenFile?: (filePath: string, target?: FileLinkTarget | number) => void; markAnswerHeadings?: boolean; answerBlockIndex?: number }) {
  // 普通文本始终读当前块；只有按需加载的完整正文进入 state，避免稳定块 key 冻结流式内容。
  const [loaded, setLoaded] = useState<{ url: string; text: string } | null>(null);
  const fullContentLoaded = loaded !== null && loaded.url === block.deferredUrl;
  const text = fullContentLoaded ? loaded.text : block.text;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = () => {
    const url = block.deferredUrl;
    if (!url) return;
    setLoading(true);
    setError(null);
    void loadDeferredContent(url).then((value) => {
      if (typeof value !== "string") throw new Error("Invalid deferred content");
      setLoaded({ url, text: value });
    }).catch((cause) => setError(String(cause))).finally(() => setLoading(false));
  };
  return <>
    <SafeMarkdownBody isStreaming={isStreaming} cwd={cwd} sessionId={sessionId} onOpenFile={onOpenFile} markAnswerHeadings={markAnswerHeadings} answerBlockIndex={answerBlockIndex}>{stripAnsi(text)}</SafeMarkdownBody>
    {block.deferredUrl && !fullContentLoaded && (
      <button type="button" onClick={load} disabled={loading} style={{ padding: 0, border: 0, background: "none", color: "var(--accent)", cursor: loading ? "default" : "pointer", fontSize: 11 }}>
        {loading ? "loading..." : "view full content"}
      </button>
    )}
    {error && <div style={{ color: "#ef4444", fontSize: 11 }}>{error}</div>}
  </>;
}

function ImageBlock({ block }: { block: ImageContent }) {
  return <MessageImage image={block} variant="assistant" />;
}

// A model looping in its thinking can write megabytes. As one text node, every
// streamed chunk laid all of it out again (the prompt anchor reads layout after
// each commit). As pieces, only the last one changes. Thinking that fits one
// piece stays one text node.
function ThinkingText({ text: rawText }: { text: string }) {
  // Escape sequences dropped, as in TextBlock (#1753).
  const text = useMemo(() => stripAnsi(rawText), [rawText]);
  const pieces = useMemo(() => splitThinkingPieces(text), [text]);
  if (pieces.length === 1) return text;
  // No memo: React already skips a div whose text is unchanged, and a memo
  // bailout keeps the old props, each a slice pinning the whole thinking of
  // its chunk (995 MB retained streaming 2M Chinese characters).
  return pieces.map((piece, index) => <div key={index}>{piece.text}</div>);
}
/** 思考框最多显示的行数：运行中与展开态都限高，超出部分在框内滚动。 */
const THINKING_MAX_LINES = 8;
const THINKING_BODY_MAX_HEIGHT = `calc(1.5em * ${THINKING_MAX_LINES})`;

export function ThinkingBlock({ block, duration, streaming = false, sessionId, entryId, blockIndex }: {
  block: ThinkingContent;
  duration?: number;
  /** 这一块正在流式输出：折叠时也显示正文（限高滚动，自动跟随到底部）。 */
  streaming?: boolean;
  sessionId?: string;
  entryId?: string;
  blockIndex: number;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(isThinkingExpandedByDefault);
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The block outlives a change of entry id (a message of this run gets its id
  // when the file is read again, #1184): what was loaded for another entry goes.
  const loadKey = `${sessionId}:${entryId}:${blockIndex}`;
  const [loadedKey, setLoadedKey] = useState(loadKey);
  if (loadedKey !== loadKey) {
    setLoadedKey(loadKey);
    setContent(null);
    setLoading(false);
    setError(null);
  }
  const tRef = useRef(t);
  tRef.current = t;
  const preview = getThinkingPreview(block.thinking);
  const text = (block.deferred ? content : block.thinking) ?? "";
  // 折叠时：运行中显示正文（限高滚动），其余情况仍是一行省略预览。
  const bodyVisible = expanded || streaming;

  const scrollRef = useRef<HTMLDivElement>(null);
  // 只有贴着底部时才跟随新内容；用户往上翻过就不要再把滚动位置抢回去。
  const followsBottomRef = useRef(true);
  useEffect(() => {
    if (!streaming) return;
    const el = scrollRef.current;
    if (!el || !followsBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [streaming, expanded, text]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    followsBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
  };

  // Keep already-mounted blocks in sync when the preference changes.
  useEffect(() => {
    const onChange = () => setExpanded(isThinkingExpandedByDefault());
    window.addEventListener(THINKING_EXPANDED_EVENT, onChange);
    return () => window.removeEventListener(THINKING_EXPANDED_EVENT, onChange);
  }, []);

  // Load deferred history content whenever the block is expanded.
  // loadThinkingContent() memoizes in-flight promises and drops failed ones
  // from its cache, so re-running this effect is cheap and a failed load can
  // be retried by collapsing and expanding the block again.
  useEffect(() => {
    if (!expanded || !block.deferred || content !== null) return;
    if (!sessionId || !entryId) {
      setError(tRef.current("i18n.thinkingUnavailable"));
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    loadThinkingContent(sessionId, entryId, blockIndex)
      .then((value) => {
        if (!cancelled) {
          setContent(value);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(errorMessage(err));
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, block.deferred, content, sessionId, entryId, blockIndex]);

  const toggle = () => setExpanded((value) => !value);
  // 整块可点：单击折叠/展开。刚拖选过正文时不抢，否则复制思考内容会顺手把卡片折叠。
  const selectionCollapsedAtDownRef = useRef(true);
  const handleMouseDown = () => {
    selectionCollapsedAtDownRef.current = window.getSelection()?.isCollapsed ?? true;
  };
  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest("button")) return;
    if (!selectionCollapsedAtDownRef.current) return;
    if (!(window.getSelection()?.isCollapsed ?? true)) return;
    toggle();
  };

  return (
    <div
      data-thinking-block=""
      data-streaming={streaming ? "true" : undefined}
      onMouseDown={handleMouseDown}
      onClick={handleClick}
      style={{
        display: "flex", alignItems: "flex-start", gap: 6, minWidth: 0,
        border: "1px solid var(--border)",
        borderRadius: 7,
        padding: "6px 10px",
        background: "var(--bg)",
        // 思考用正文字体、灰字，工具行仍是等宽字体：一眼分清「想」和「做」。
        fontFamily: "var(--font-ui)",
        fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
        lineHeight: 1.5,
        cursor: "pointer",
      }}
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={`${t("i18n.thinking")}${preview ? `: ${preview}` : ""}`}
        title={t("i18n.thinking")}
        onClick={(event) => {
          event.stopPropagation();
          toggle();
        }}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          width: bodyVisible ? 14 : "100%",
          flexShrink: bodyVisible ? 0 : 1,
          minWidth: 0,
          minHeight: "1.5em",
          padding: 0,
          background: "transparent",
          border: "none",
          color: "var(--text-muted)",
          cursor: "pointer",
          font: "inherit",
          textAlign: "left",
        }}
      >
        <ThinkingIcon active={expanded} />
        {!bodyVisible && (
          <span aria-hidden="true" style={{ flexShrink: 0, color: "var(--text-dim)", fontSize: "0.92em", fontWeight: 500 }}>{t("i18n.thinking")}</span>
        )}
        {!bodyVisible && (
          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {preview ? <ReactMarkdown allowedElements={[]} unwrapDisallowed skipHtml>{preview}</ReactMarkdown> : "..."}
          </span>
        )}
      </button>
      {bodyVisible && (
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          style={{
            flex: 1,
            minWidth: 0,
            maxHeight: THINKING_BODY_MAX_HEIGHT,
            overflowY: "auto",
            overflowX: "hidden",
            color: error ? "#f87171" : "var(--text-muted)",
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }}
        >
          {loading ? t("i18n.loadingThinking") : error ?? <ThinkingText text={text} />}
        </div>
      )}
      {duration !== undefined && (
        <span style={{ flexShrink: 0, color: "var(--text-dim)", fontVariantNumeric: "tabular-nums" }}>{duration}s</span>
      )}
    </div>
  );
}


function isSubagentToolDetails(value: unknown): value is SubagentToolDetails {
  if (!value || typeof value !== "object") return false;
  const details = value as Partial<SubagentToolDetails>;
  return details.kind === "pi-web-subagent" && typeof details.sessionId === "string";
}

/** A duration pi recorded on a message, or undefined when there is none to trust. */
function recordedDurationMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

// `resultFooter` is drawn under the result, so only while the card is expanded:
// what it offers acts on the result the reader is looking at.
// `notRun`: the message ended aborted or in an error, so pi ran none of its
// calls and no result will come (pi-agent-core's agent loop).
function ToolCallBlock({ block, result, notRun, duration, clock, onOpenSubagent, resultFooter, timing, timingRunning, cwd }: { block: ToolCallContent; result?: ToolResultMessage; notRun?: boolean; duration?: number; clock?: ToolClock; onOpenSubagent?: (sessionId: string, label: string) => void; resultFooter?: ReactNode; timing?: ToolTimingInfo; timingRunning?: boolean; /** 会话目录：折叠行预览里去掉它（`stripProjectDir`），悬停仍是原文。 */ cwd?: string }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(() => isToolCallExpanded(block.toolCallId));
  const cardRef = useRef<HTMLDivElement>(null);
  const [deferredInput, setDeferredInput] = useState<unknown>(null);
  const [deferredError, setDeferredError] = useState<string | null>(null);
  const toggleExpanded = () => {
    const next = !expanded;
    setToolCallExpanded(block.toolCallId, next);
    setExpanded(next);
  };
  const collapseFromRail = () => {
    const top = cardRef.current?.getBoundingClientRect().top;
    setToolCallExpanded(block.toolCallId, false);
    setExpanded(false);
    if (top !== undefined && top < 64) {
      requestAnimationFrame(() => cardRef.current?.scrollIntoView({ block: "nearest" }));
    }
  };
  const writtenFileText = getWrittenFileText(block);
  const inputStr = writtenFileText ?? (deferredInput === null
    ? getToolCallInputText(block) : JSON.stringify(deferredInput, null, 2));
  const isStreamingInput = block.rawInput !== undefined;
  const isEditTool = isEditToolName(block.toolName);
  const resultDiff = result && !result.isError ? getResultDiff(result) : null;
  // A call that names no file (an anchor-addressed edit) is labelled with the
  // one file its result's patch changed, the path its TUI renderer shows.
  const resultDiffText = resultDiff?.text;
  const resultPatchPath = useMemo(() => singlePatchPath(resultDiffText), [resultDiffText]);
  const patchFiles = getApplyPatchFiles(block, result);
  // An edit whose arguments are complete and whose result has not arrived yet:
  // the diff its edits make, until the result's own diff replaces it (#1625).
  // A call that will never run (its message aborted or failed) gets none: pi's
  // TUI gives it an error result instead of a preview.
  const editPreviewInput = expanded && isEditTool && !isStreamingInput && !result && !notRun ? block.input : null;
  const editPreview = useMemo(() => {
    const file = editPreviewInput === null ? null : editPreviewFile(editPreviewInput);
    return file ? [file] : null;
  }, [editPreviewInput]);
  const patchLabel = isApplyPatchToolName(block.toolName)
    ? summarizeApplyPatchInput(block)
    : null;
  // A script and the calls it made, instead of the input JSON. Streamed input is
  // still incomplete JSON and keeps the generic view.
  const codemodeCode = block.toolName === CODEMODE_TOOL_NAME && !isStreamingInput ? codemodeScript(block.input) : null;
  const codemode = codemodeCode === null ? null : { code: codemodeCode, ...codemodeCalls(result?.details) };
  // A running script's progress snapshot has calls but no content yet.
  const codemodeRunning = codemode !== null && result !== undefined && result.content.length === 0;

  // Flat arguments as rows instead of a JSON blob, unless the card has a view of
  // its own (a write's file text, codemode, an applied patch). See `lib/tool-fields.ts`.
  // Input still streaming goes through pi's own partial parse, the arguments its
  // TUI draws live, so a multi-line command shows its lines before the call ends.
  const toolFields =
    expanded && writtenFileText === null && codemode === null && patchFiles === null
      ? toolFieldsOfInput(isStreamingInput ? parseStreamingJson(block.rawInput) : block.input)
      : null;

  // `server/tool` instead of the registered `mcp__server__tool`, as pi's TUI shows it.
  const mcpLabel = mcpToolLabel(block.toolName, result?.details);

  // Result display
  const resultContent = result ? (codemode ? stripCodemodeHeader(result.content) : result.content) : [];
  const joinedResultText = result
    ? resultContent.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("\n")
    : null;
  const resultText = mcpLabel && joinedResultText !== null ? prettyMcpResultText(joinedResultText) : joinedResultText;
  const resultImages = getMessageImages(resultContent);
  const resultIsEmpty = resultText === null ? false : (resultText.trim() === "(no output)" || resultText.trim() === "");
  useEffect(() => {
    if (!expanded || !block.deferredUrl || deferredInput !== null) return;
    let cancelled = false;
    void loadDeferredContent(block.deferredUrl).then((value) => {
      if (!cancelled) setDeferredInput(value);
    }).catch((error) => {
      if (!cancelled) setDeferredError(String(error));
    });
    return () => { cancelled = true; };
  }, [block.deferredUrl, deferredInput, expanded]);
  const isError = (result?.isError ?? false)
    || (isApplyPatchToolName(block.toolName) && applyPatchResultHasFailures(result?.details));
  const subagent = isSubagentToolDetails(result?.details) ? result.details : null;
  const imageUnsupportedBy = readImageUnsupportedModel(block.toolName, result?.details);
  const codemodeCallCount = codemode ? codemode.calls.length + codemode.omitted : 0;
  const running = timingRunning ?? (!notRun && (clock ? "startedAt" in clock : isStreamingInput || result?.isPartial === true));
  const previewText = isStreamingInput
    ? t("chat.generatingToolInput")
    : (patchLabel ?? (codemode ? codemodeScriptPreview(codemode.code) : toolInputPreview(block.input, resultPatchPath, block.toolName, cwd)));
  // 预览去掉了项目目录时，悬停给出原文。
  const fullPreview = !isStreamingInput && !patchLabel && !codemode && cwd ? toolInputPreview(block.input, resultPatchPath, block.toolName) : previewText;
  const previewTitle = fullPreview !== previewText ? fullPreview : undefined;

  return (
    <div ref={cardRef}
      className={expanded ? undefined : "tool-call-row"}
      data-tool-status={isError ? "error" : notRun ? "not-run" : result && !result.isPartial ? "completed" : "running"}
      style={{
        borderRadius: 7,
        overflow: "hidden",
        fontSize: 12,
        // 折叠态仍是一行，但保留状态边框（成功绿 / 失败红 / 运行中与未执行中性色）：
        // 没有边框时整条命令在瀑布流里没有落点，分不清哪几行是同一次调用。
        border: isError
          ? "1px solid rgba(248,113,113,0.45)"
          : notRun || running || !result
            ? "1px solid var(--border)"
            : "1px solid rgba(34,197,94,0.25)",
        background: isError
          ? "rgba(248,113,113,0.05)"
          : notRun || running || !result
            ? undefined
            : "rgba(34,197,94,0.04)",
      }}
    >
      {/* ── Tool call header ── */}
      <div style={{ display: "flex", alignItems: "stretch", minWidth: 0 }}>
        <button
          onClick={toggleExpanded}
          aria-expanded={expanded}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 7,
            flex: 1,
            minWidth: 0,
            padding: expanded ? "6px 10px" : "4px 8px",
            background: "none",
            border: "none",
            color: "var(--text-muted)",
            cursor: "pointer",
            fontSize: 12,
            textAlign: "left",
          }}
        >
          <span
            aria-hidden
            style={{ flexShrink: 0, width: 7, height: 7, borderRadius: "50%", background: isError ? "#f87171" : running || notRun || !result ? "var(--text-dim)" : "#16a34a" }}
          />
          <span
            title={block.toolName}
            style={{ color: isError ? "#f87171" : expanded ? "#16a34a" : "var(--text-muted)", fontFamily: "var(--font-mono)", fontWeight: 600, fontSize: 11, flexShrink: 1, minWidth: 0, maxWidth: "40%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
          >
            {mcpLabel ? (
              <>
                <span style={{ fontWeight: 500, opacity: 0.75 }}>{mcpLabel.server}/</span>
                {mcpLabel.tool}
              </>
            ) : block.toolName}
          </span>
          <span title={previewTitle} style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 11, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1, minWidth: 0 }}>
            {previewText}
          </span>
          {codemodeCallCount > 0 && (
            <span style={{ fontSize: 11, color: "var(--text-dim)", flexShrink: 0, fontVariantNumeric: "tabular-nums" }}>
              {codemodeCallCount === 1 ? t("codemode.callCountOne") : t("codemode.callCount", { count: codemodeCallCount })}
            </span>
          )}
          <ToolTiming
            clock={clock}
            startedAt={timing?.startedAt ?? result?.toolTiming?.startedAt ?? block.startedAt
              ?? (result?.durationMs !== undefined && result.timestamp !== undefined ? result.timestamp - result.durationMs : undefined)}
            durationMs={timing?.durationMs ?? result?.toolTiming?.durationMs ?? duration}
            running={running}
          />
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--text-dim)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, transform: expanded ? "rotate(180deg)" : "none", transition: "transform 0.15s" }}>
            <polyline points="2 3.5 5 6.5 8 3.5" />
          </svg>
        </button>
        {subagent && onOpenSubagent && (
          <button
            type="button"
            onClick={() => onOpenSubagent(subagent.sessionId, subagent.description || subagent.profile)}
            title={t("subagent.openTab")}
            aria-label={t("subagent.openTab")}
            style={{ width: 32, display: "grid", placeItems: "center", border: "none", borderLeft: "1px solid var(--border)", background: "none", color: "var(--text-muted)", cursor: "pointer", flexShrink: 0 }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="5" y="7" width="14" height="11" rx="2" /><path d="M9 11h.01M15 11h.01M9 15h6M12 7V4M10 4h4" /></svg>
          </button>
        )}
      </div>

      {/* ── Result images — always visible, independent of the collapsed details ── */}
      {resultImages.length > 0 && <div style={{ display: "flex", gap: 8, flexWrap: "wrap", padding: 10 }}>{resultImages.map((image, index) => <MessageImage key={index} image={image} variant="assistant" />)}</div>}

      {/* ── The model saw a placeholder for the image above: shown collapsed too, as pi's TUI does ── */}
      {imageUnsupportedBy && (
        <div
          data-image-unsupported-notice
          style={{
            padding: "6px 10px",
            color: TRANSCRIPT_NOTICE_WARNING_COLOR,
            fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
            lineHeight: 1.5,
            background: "var(--bg)",
            borderTop: "1px solid rgba(34,197,94,0.15)",
          }}
        >
          {t("chat.readImageUnsupported", { model: imageUnsupportedBy })}
        </div>
      )}

      {/* ── Expanded body with clickable left collapse rail ── */}
      {expanded && (
        <div className="collapse-rail-layout">
          <button
            type="button"
            className={`collapse-rail-btn collapse-rail-btn--card${isError ? " collapse-rail-btn--card-error" : ""}`}
            onClick={collapseFromRail}
            title={t("i18n.collapse")}
            aria-label={t("i18n.collapse")}
          />
          <div className="collapse-rail-content">
            {/* ── Expanded: input args (only when no richer view exists); a codemode script in place of its JSON ── */}
            {(isStreamingInput || !isEditTool || (!result && !notRun && !editPreview)) && !patchFiles && (
              toolFields ? (
                <div
                  style={{
                    padding: "6px 10px 8px",
                    background: "var(--bg-subtle)",
                    borderTop: isError ? "1px solid rgba(248,113,113,0.25)" : "1px solid rgba(34,197,94,0.2)",
                  }}
                >
                  <ToolFieldRows fields={toolFields} />
                </div>
              ) : (
                <pre
                  style={{
                    margin: 0,
                    padding: "8px 10px",
                    color: "var(--text-muted)",
                    fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
                    lineHeight: 1.5,
                    overflow: "auto",
                    background: "var(--bg-subtle)",
                    borderTop: isError ? "1px solid rgba(248,113,113,0.25)" : "1px solid rgba(34,197,94,0.2)",
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-all",
                  }}
                >
                  {codemode ? codemode.code.replace(/\r/g, "").trimEnd() : inputStr}
                  {deferredError ? `\n${deferredError}` : ""}
                </pre>
              )
            )}

            {/* ── Expanded: the calls a codemode script made ── */}
            {codemode && (
              <CodemodeCallList calls={codemode.calls} omitted={codemode.omitted} isError={isError} />
            )}

            {/* ── Expanded: a pending edit's diff, from its arguments ── */}
            {editPreview && (
              <div style={{ borderTop: "1px solid rgba(34,197,94,0.15)", background: "var(--bg)" }}>
                <SplitFilesView files={editPreview} />
              </div>
            )}

            {/* ── Expanded: applied-patch split diff ── */}
            {patchFiles && (
              <div style={{ borderTop: "1px solid rgba(34,197,94,0.15)", background: "var(--bg)" }}>
                <SplitFilesView files={patchFiles} />
              </div>
            )}

            {/* ── Paired result — only shown when expanded ── */}
            {result && patchFiles && isError && (
              <PairedResult
                text={resultText ?? ""}
                textBlocks={result.content.filter((item): item is TextContent => item.type === "text")}
                images={[]}
                isEmpty={resultIsEmpty}
                isError={isError}
              />
            )}
            {result && !patchFiles && !codemodeRunning && (
              resultDiff ? (
                <PairedDiffResult
                  diff={resultDiff}
                />
              ) : (!resultIsEmpty || resultImages.length === 0) && (
                <PairedResult
                  text={resultText ?? ""}
                  textBlocks={result.content.filter((item): item is TextContent => item.type === "text")}
                  images={[]}
                  isEmpty={resultIsEmpty}
                  isError={isError}
                />
              )
            )}
            {result && resultFooter}
          </div>
        </div>
      )}
    </div>
  );
}

interface ResultDiff {
  text: string;
}

function PairedDiffResult({ diff }: {
  diff: ResultDiff;
}) {
  return (
    <div
      style={{
        borderTop: "1px solid rgba(34,197,94,0.15)",
        background: "var(--bg)",
      }}
    >
      <SplitPatchView text={diff.text} />
    </div>
  );
}

function SplitPatchView({ text }: { text: string }) {
  const files = useMemo(() => parseUnifiedPatch(text), [text]);
  if (!files) return <PatchTextView text={text} />;
  return <SplitFilesView files={files} />;
}

/** Two code columns side by side, or one column of patch lines. */
export type PatchDiffLayout = "split" | "stacked";

/**
 * The patch as the viewport can show it. Two columns need two code columns side
 * by side, which a phone does not have: there the same rows read as one column
 * — a removed line above the line that replaces it, each with its own number —
 * the way the file viewer's diff has always been drawn. See `unifiedDiffLines()`.
 */
function SplitFilesView({ files }: { files: SplitDiffFile[] }) {
  const layout: PatchDiffLayout = useIsMobile() ? "stacked" : "split";
  return <PatchDiffFiles files={files} layout={layout} />;
}

export function PatchDiffFiles({ files, layout }: { files: SplitDiffFile[]; layout: PatchDiffLayout }) {
  const { t } = useI18n();
  const showFileHeaders = files.length > 1;

  return (
    <div style={{ maxHeight: 560, overflowY: "auto", overflowX: "hidden", background: "var(--bg)" }}>
      {files.map((file, fileIndex) => (
        <div
          key={fileIndex}
          style={{
            minWidth: 0,
            borderTop: fileIndex === 0 ? "none" : "1px solid var(--border)",
            fontFamily: "var(--font-mono)",
            fontWeight: "var(--font-mono-weight)",
            fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
            lineHeight: 1.55,
          }}
        >
          {showFileHeaders && layout === "split" && (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)",
                position: "sticky",
                top: 0,
                zIndex: 1,
                background: "var(--bg-panel)",
                borderBottom: "1px solid var(--border)",
              }}
            >
               <SplitDiffHeader title={file.oldPath || t("i18n.before")} side="left" />
               <SplitDiffHeader title={file.newPath || t("i18n.after")} side="right" />
            </div>
          )}

          {showFileHeaders && layout === "stacked" && stackedFilePath(file) && (
            <div
              title={stackedFilePath(file)}
              style={{
                position: "sticky",
                top: 0,
                zIndex: 1,
                padding: "5px 10px",
                color: "var(--text-dim)",
                background: "var(--bg-panel)",
                borderBottom: "1px solid var(--border)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {stackedFilePath(file)}
            </div>
          )}

          {layout === "split" && (
          <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)" }}>
            {file.rows.map((row, rowIndex) => {
              if (row.type === "hunk") {
                return null;
              }
              if (row.type === "gap") {
                return <DiffGapRow key={rowIndex} gap={row} />;
              }

              return (
                <div key={rowIndex} style={{ display: "contents" }}>
                  <SplitDiffCellView cell={row.left} side="left" />
                  <SplitDiffCellView cell={row.right} side="right" />
                </div>
              );
            })}
          </div>
          )}

          {layout === "stacked" && unifiedDiffLines(file).map((line, lineIndex) => (
            line.type === "gap"
              ? <DiffGapRow key={lineIndex} gap={line} />
              : <StackedDiffLineView key={lineIndex} line={line} />
          ))}
        </div>
      ))}
    </div>
  );
}

/** Unchanged lines the patch leaves out between two hunks, across the whole width. */
function DiffGapRow({ gap }: { gap: SplitDiffGap }) {
  const { t } = useI18n();
  return (
    <div
      style={{
        gridColumn: "1 / -1",
        padding: "0 10px",
        color: "var(--text-dim)",
        background: "var(--bg-panel)",
        borderTop: "1px solid var(--border)",
        borderBottom: "1px solid var(--border)",
        userSelect: "none",
      }}
    >
      {gap.count === null ? "⋯" : `⋯ ${diffGapLabel(gap.count, t)}`}
    </div>
  );
}

/** The file a stacked section is named for: the new path, the one that survives, unless the file was deleted. */
function stackedFilePath(file: SplitDiffFile): string {
  if (file.newPath && file.newPath !== "/dev/null") return file.newPath;
  return file.oldPath || file.newPath || "";
}

function StackedDiffLineView({ line }: { line: UnifiedDiffLine }) {
  return (
    <SplitDiffCellView
      side="right"
      cell={{
        // One gutter, so a removed line keeps the old number and everything else the new one.
        lineNo: line.type === "removed" ? line.oldLineNo : line.newLineNo,
        text: line.text,
        type: line.type,
      }}
    />
  );
}

function SplitDiffHeader({ title, side }: { title: string; side: "left" | "right" }) {
  return (
    <div
      title={title}
      style={{
        padding: "5px 10px",
        color: "var(--text-dim)",
        borderRight: side === "left" ? "1px solid var(--border)" : "none",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
      }}
    >
      {title}
    </div>
  );
}

function SplitDiffCellView({ cell, side }: { cell: SplitDiffCell; side: "left" | "right" }) {
  const bg =
    cell.type === "added"
      ? "rgba(34,197,94,0.12)"
      : cell.type === "removed"
      ? "rgba(248,113,113,0.13)"
      : cell.type === "empty"
      ? "var(--bg-subtle)"
      : "transparent";
  const marker =
    cell.type === "added" ? "+" : cell.type === "removed" ? "-" : " ";
  const markerColor =
    cell.type === "added" ? "#22c55e" : cell.type === "removed" ? "#f87171" : "var(--text-dim)";

  return (
    <div
      style={{
        display: "flex",
        minWidth: 0,
        background: bg,
        borderRight: side === "left" ? "1px solid var(--border)" : "none",
      }}
    >
      <span
        style={{
          width: 42,
          padding: "0 6px",
          textAlign: "right",
          color: "var(--text-dim)",
          userSelect: "none",
          background: "var(--bg-panel)",
          borderRight: "1px solid var(--border)",
          flexShrink: 0,
        }}
      >
        {cell.lineNo ?? ""}
      </span>
      <span
        style={{
          width: 18,
          padding: "0 5px",
          color: markerColor,
          userSelect: "none",
          fontWeight: cell.type === "context" || cell.type === "empty" ? 400 : 700,
          flexShrink: 0,
        }}
      >
        {marker}
      </span>
      <span
        style={{
          flex: 1,
          minWidth: 0,
          padding: "0 10px 0 0",
          color: cell.type === "empty" ? "var(--text-dim)" : "var(--text)",
          whiteSpace: "pre-wrap",
          overflowWrap: "anywhere",
        }}
      >
        {cell.text || "\u00a0"}
      </span>
    </div>
  );
}

function PatchTextView({ text }: { text: string }) {
  const lines = text.split(/\r?\n/);

  return (
    <div style={{ maxHeight: 520, overflowY: "auto", overflowX: "hidden", fontFamily: "var(--font-mono)", fontWeight: "var(--font-mono-weight)", fontSize: "calc(12px + var(--chat-font-size-offset, 0px))", lineHeight: 1.55, minWidth: 0 }}>
      {lines.map((line, i) => {
        const kind =
          line.startsWith("@@") ? "hunk" :
          line.startsWith("+") && !line.startsWith("+++") ? "added" :
          line.startsWith("-") && !line.startsWith("---") ? "removed" :
          "context";
        const bg =
          kind === "added" ? "rgba(34,197,94,0.12)" :
          kind === "removed" ? "rgba(248,113,113,0.13)" :
          kind === "hunk" ? "rgba(96,165,250,0.12)" :
          "transparent";
        const color =
          kind === "added" ? "#22c55e" :
          kind === "removed" ? "#f87171" :
          kind === "hunk" ? "var(--accent)" :
          "var(--text)";

        return (
          <div
            key={i}
            style={{
              display: "flex",
              background: bg,
              borderLeft: kind === "added"
                ? "3px solid #22c55e"
                : kind === "removed"
                ? "3px solid #f87171"
                : kind === "hunk"
                ? "3px solid var(--accent)"
                : "3px solid transparent",
            }}
          >
            <span
              style={{
                width: 48,
                padding: "0 8px",
                color: "var(--text-dim)",
                background: "var(--bg-panel)",
                borderRight: "1px solid var(--border)",
                textAlign: "right",
                userSelect: "none",
                flexShrink: 0,
              }}
            >
              {i + 1}
            </span>
            <span style={{ padding: "0 10px", whiteSpace: "pre-wrap", overflowWrap: "anywhere", color }}>
              {line || "\u00a0"}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Split diff rows for an apply_patch-style tool call.
 *
 * Prefers parsing the V4A patch document from the call input. The extension's
 * applied result preview contains the complete old/new file with unchanged
 * lines, so it is only used as a fallback when the call input is unavailable.
 * A single call may contain several file operations — each becomes its own
 * file section.
 */
function getApplyPatchFiles(block: ToolCallContent, result?: ToolResultMessage): SplitDiffFile[] | null {
  if (!isApplyPatchToolName(block.toolName)) return null;

  const fromInput = parseApplyPatchInput(getApplyPatchInputText(block.input, block.rawInput));
  if (fromInput) return fromInput;

  const details = result && !result.isError ? (result as ToolResultMessage & { details?: unknown }).details : undefined;
  if (isRecord(details)) {
    const fromPreview = applyPatchPreviewToFiles(details.preview);
    if (fromPreview) return fromPreview;
  }

  return null;
}

/** Header label listing the files targeted by an apply_patch call. */
function summarizeApplyPatchInput(block: ToolCallContent): string | null {
  const paths = extractApplyPatchPaths(getApplyPatchInputText(block.input, block.rawInput));
  if (paths.length === 0) return null;
  return paths.join(", ").slice(0, 120);
}

function getResultDiff(result: ToolResultMessage): ResultDiff | null {
  const details = (result as ToolResultMessage & { details?: unknown }).details;
  if (!isRecord(details)) return null;

  const patch = typeof details.patch === "string" ? details.patch : null;
  if (patch) return { text: patch };

  const diff = typeof details.diff === "string" ? details.diff : null;
  if (diff) return { text: diff };

  return null;
}

/** The file a result's patch changed, when it changed exactly one. */
function singlePatchPath(text: string | undefined): string | null {
  if (!text) return null;
  const files = parseUnifiedPatch(text);
  return files?.length === 1 ? stackedFilePath(files[0]) || null : null;
}

/**
 * The model a `read` result says saw a placeholder instead of its image. pi 1.6 keeps this out of the
 * content the model gets and records it in `details.imageUnsupportedByModel` (#12131); its TUI read
 * renderer draws it under the card, collapsed or not.
 */
export function readImageUnsupportedModel(toolName: string, details: unknown): string | null {
  if (toolName !== "read" || !isRecord(details)) return null;
  const model = details.imageUnsupportedByModel;
  return typeof model === "string" && model !== "" ? model : null;
}

function PairedResult({ text, textBlocks, images, isEmpty, isError }: {
  text: string;
  textBlocks: TextContent[];
  images: ImageContent[];
  isEmpty: boolean;
  isError: boolean;
}) {
  const { t } = useI18n();
  return (
    <div
      style={{
        borderTop: `1px solid ${isError ? "rgba(248,113,113,0.3)" : "rgba(34,197,94,0.15)"}`,
        background: isError ? "rgba(248,113,113,0.04)" : "var(--bg-subtle)",
      }}
    >
      {images.length > 0 && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", padding: 10, background: "var(--bg)" }}>
          {images.map((image, index) => <MessageImage key={index} image={image} variant="assistant" />)}
        </div>
      )}
      {(text.trim() !== "" || textBlocks.length > 0) && (textBlocks.some((block) => block.deferredUrl) ? (
        <div style={{ padding: "8px 10px", background: "var(--bg)" }}>
          {textBlocks.map((block, index) => <TextBlock key={index} block={block} />)}
        </div>
      ) : <pre
        style={{
          margin: 0,
          padding: "8px 10px",
          color: isError ? "#f87171" : (isEmpty ? "var(--text-dim)" : "var(--text-muted)"),
          fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
          lineHeight: 1.5,
          overflow: "auto",
          maxHeight: 400,
          background: "var(--bg)",
          whiteSpace: "pre-wrap",
          wordBreak: "break-all",
          fontStyle: isEmpty ? "italic" : "normal",
          opacity: isEmpty ? 0.6 : 1,
        }}
      >
         {isEmpty ? t("i18n.noOutput") : text}
      </pre>)}
    </div>
  );
}

function CompactionMessageView({ message }: { message: CustomMessage }) {
  const { t } = useI18n();
  // Collapsed by default, as in pi's TUI: a summary can run to pages.
  const [expanded, setExpanded] = useState(false);
  const summary = getMessageText(message.content);
  const time = formatTime(message.timestamp);
  const tokensBefore = (message.details as { tokensBefore?: unknown } | undefined)?.tokensBefore;
  // pi's notices.compactionCosts (#1265): what the compaction billed, in its card.
  const costNotice = getTranscriptNotices(message).find((notice) => notice.kind === "summary_cost" && notice.source === "compaction");

  return (
    <div style={{ marginBottom: 16 }}>
      <div
        style={{
          border: "1px solid var(--border)",
          borderRadius: 8,
          overflow: "hidden",
          background: "var(--bg)",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "7px 10px",
            borderBottom: "1px solid var(--border)",
            background: "var(--bg-panel)",
            color: "var(--text-muted)",
          }}
        >
          <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, fontWeight: 650 }}>
            compaction
          </span>
          {time && <span style={{ marginLeft: "auto", color: "var(--text-dim)", fontSize: 10 }}>{time}</span>}
        </div>

        <div style={{ padding: "11px 13px 12px" }}>
          <button
            type="button"
            aria-expanded={expanded}
            title={expanded ? t("i18n.collapse") : t("i18n.expand")}
            onClick={() => setExpanded((v) => !v)}
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 8,
              width: "100%",
              padding: 0,
              border: "none",
              background: "transparent",
              color: "var(--text)",
              cursor: "pointer",
              font: "inherit",
              textAlign: "left",
            }}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0, marginTop: 4, color: "var(--text-muted)", transform: expanded ? "rotate(90deg)" : "none", transition: "transform 0.15s" }}>
              <polyline points="4 2.5 7.5 6 4 9.5" />
            </svg>
            <span style={{ minWidth: 0 }}>
              <span style={{ display: "block", fontSize: "calc(15px + var(--chat-font-size-offset, 0px))", fontWeight: 700, lineHeight: 1.35 }}>
                {t("i18n.conversationCompacted")}
              </span>
              {typeof tokensBefore === "number" && Number.isFinite(tokensBefore) && (
                <span style={{ display: "block", marginTop: 3, color: "var(--text-muted)", fontSize: "calc(13px + var(--chat-font-size-offset, 0px))", lineHeight: 1.5 }}>
                  {t("i18n.compactedFromTokens", { tokens: tokensBefore.toLocaleString() })}
                </span>
              )}
              {costNotice && (
                <span style={{ display: "block", marginTop: 2, color: TRANSCRIPT_NOTICE_WARNING_COLOR, fontSize: "calc(12px + var(--chat-font-size-offset, 0px))", lineHeight: 1.5 }}>
                  {transcriptNoticeText(t, costNotice)}
                </span>
              )}
            </span>
          </button>
          {expanded && <CompactionSummaryDetails summary={summary} />}
        </div>
      </div>
    </div>
  );
}

export function CompactionSummaryDetails({ summary }: { summary: string }) {
  const { t } = useI18n();
  const parsedSummary = useMemo(() => parseCompactionSummary(summary), [summary]);

  return (
    <div style={{ marginTop: 10 }}>
      {parsedSummary.body ? (
        <MarkdownBody className="markdown-compaction-message">{parsedSummary.body}</MarkdownBody>
      ) : (
         <span style={{ color: "var(--text-dim)", fontSize: 12 }}>{t("i18n.noSummary")}</span>
      )}
      <CompactionFileMetadata readFiles={parsedSummary.readFiles} modifiedFiles={parsedSummary.modifiedFiles} />
    </div>
  );
}

function CompactionFileMetadata({ readFiles, modifiedFiles }: { readFiles: string[]; modifiedFiles: string[] }) {
  const { t } = useI18n();
  const total = readFiles.length + modifiedFiles.length;
  if (total === 0) return null;

  const parts = [];
  if (readFiles.length > 0) parts.push(`${readFiles.length} read`);
  if (modifiedFiles.length > 0) parts.push(`${modifiedFiles.length} modified`);

  return (
    <details className="compaction-file-details">
       <summary>{t("i18n.fileContext", { details: parts.join(", ") })}</summary>
       {modifiedFiles.length > 0 && <CompactionFileList title={t("i18n.modifiedFiles")} files={modifiedFiles} />}
       {readFiles.length > 0 && <CompactionFileList title={t("i18n.readFiles")} files={readFiles} />}
    </details>
  );
}

function CompactionFileList({ title, files }: { title: string; files: string[] }) {
  return (
    <div className="compaction-file-section">
      <div className="compaction-file-title">{title}</div>
      <ul className="compaction-file-list">
        {files.map((file) => (
          <li key={file}>{file}</li>
        ))}
      </ul>
    </div>
  );
}
export function getToolCallInputText(block: ToolCallContent): string {
  return block.rawInput ?? JSON.stringify(block.input, null, 2);
}

const WRITE_VIEW_KEYS = new Set(["path", "file_path", "content"]);

// A write's file text in place of its JSON: the header already shows the path.
// Streamed input is still incomplete JSON, and any other argument (a mode, a
// title) would vanish from this view, so those calls, and an empty file, keep
// the generic view.
function getWrittenFileText(block: ToolCallContent): string | null {
  if (block.rawInput !== undefined || !isWriteToolName(block.toolName)) return null;
  const { content } = block.input;
  if (typeof content !== "string" || content === "") return null;
  return Object.keys(block.input).every((key) => WRITE_VIEW_KEYS.has(key)) ? content : null;
}

const TOOL_FIELD_LABEL: CSSProperties = {
  padding: "4px 12px 4px 0",
  color: "var(--text-dim)",
  fontSize: "calc(11px + var(--chat-font-size-offset, 0px))",
  whiteSpace: "nowrap",
  verticalAlign: "top",
};

const TOOL_FIELD_VALUE: CSSProperties = {
  padding: "4px 0",
  color: "var(--text-muted)",
  fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
  fontFamily: "var(--font-mono)",
  overflowWrap: "anywhere",
};

// A value with newlines of its own keeps them, scrolled in place.
const TOOL_FIELD_BLOCK: CSSProperties = {
  margin: 0,
  padding: "8px 10px",
  maxHeight: 260,
  overflow: "auto",
  border: "1px solid var(--border)",
  borderRadius: 6,
  background: "var(--bg)",
  font: "inherit",
  lineHeight: 1.5,
  whiteSpace: "pre-wrap",
};

function ToolFieldRows({ fields }: { fields: ToolField[] }) {
  return (
    <table style={{ borderCollapse: "collapse" }}>
      <tbody>
        {fields.map((field) => (
          <tr key={field.key}>
            <td style={TOOL_FIELD_LABEL}>{field.key}</td>
            <td style={TOOL_FIELD_VALUE}>
              {field.multiline ? <pre style={TOOL_FIELD_BLOCK}>{field.value}</pre> : field.value}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function getToolPreview(block: ToolCallContent, resultPatchPath: string | null): string {
  const input = block.input;
  if (!input || typeof input !== "object") return "";
  const keys = Object.keys(input);
  if (keys.length === 0) return "";

  // Common tool input patterns
  if ("command" in input) return String(input.command).slice(0, 120);
  if ("path" in input) return String(input.path).slice(0, 120);
  if ("file_path" in input) return String(input.file_path).slice(0, 120);
  if (resultPatchPath) return resultPatchPath.slice(0, 120);
  if ("pattern" in input) return String(input.pattern).slice(0, 120);
  if ("query" in input) return String(input.query).slice(0, 120);

  const first = input[keys[0]];
  return String(first).slice(0, 120);
}
function formatUsage(usage: {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: { total: number };
}): StatPart[] {
  // pi's TUI footer: ↑1.2k ↓567 R8.9k W12, with its formatTokens().
  const parts: StatPart[] = [];
  if (usage.input) parts.push({ icon: "up", before: "↑", text: formatNoticeTokens(usage.input) });
  if (usage.output) parts.push({ icon: "down", before: "↓", text: formatNoticeTokens(usage.output) });
  if (usage.cacheRead) parts.push({ text: `R${formatNoticeTokens(usage.cacheRead)}` });
  if (usage.cacheWrite) parts.push({ text: `W${formatNoticeTokens(usage.cacheWrite)}` });
  if (usage.cost?.total) parts.push({ text: `$${usage.cost.total.toFixed(4)}` });
  return parts;
}

// "took 12s" as a clock and "12s": the words around the time stay as hidden
// text, wherever the language puts them.
function formatDurationPart(label: string, time: string): StatPart {
  const index = label.indexOf(time);
  if (index < 0) return { text: label };
  return { icon: "clock", before: label.slice(0, index), text: time, after: label.slice(index + time.length) };
}

/** One count of the stats line; `before`/`after` are copied and read aloud, not shown. */
interface StatPart {
  text: string;
  icon?: "up" | "down" | "clock";
  before?: string;
  after?: string;
  /** 覆盖这一项的颜色（例如红色的中止标记）；不设时跟随统计行的 dim 色。 */
  color?: string;
}

const STAT_ICON_PATHS = {
  up: "M6 10.5V1.5M2.5 5 6 1.5 9.5 5",
  down: "M6 1.5v9M2.5 7 6 10.5 9.5 7",
  clock: "M6 1.25a4.75 4.75 0 1 0 0 9.5 4.75 4.75 0 1 0 0-9.5M6 3.5V6l1.75 1",
};

// Unseen but still text: font-size 0 stays in a copied selection, where a
// zero-width overflow box drops it and sr-only's absolute box adds a line break.
const HIDDEN_STAT_TEXT: CSSProperties = { fontSize: 0 };

// ↑ and ↓ come from whatever font has them: Segoe UI or a CJK fallback on
// Windows draws them small, heavy or off the baseline. The icons are drawn
// here instead; their text stays, zero-width, for copying and screen readers.
// Everything stays inline: a block or flex box would copy as a line break
// between the icon and its count.
function UsagePart({ part }: { part: StatPart }) {
  if (!part.icon) return <span style={part.color ? { color: part.color } : undefined}>{part.text}</span>;
  return (
    <span>
      {part.before && <span style={HIDDEN_STAT_TEXT}>{part.before}</span>}
      <svg
        width={part.icon === "clock" ? 10 : 9}
        height={part.icon === "clock" ? 10 : 9}
        viewBox="0 0 12 12"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
        style={{ display: "inline", verticalAlign: part.icon === "clock" ? "-0.1em" : "-0.05em", marginRight: part.icon === "clock" ? 3 : 1 }}
      >
        <path d={STAT_ICON_PATHS[part.icon]} />
      </svg>
      {part.text}
      {part.after && <span style={HIDDEN_STAT_TEXT}>{part.after}</span>}
    </span>
  );
}

function BashExecutionView({ message, sessionId }: { message: BashExecutionMessage; sessionId?: string }) {
  const { t } = useI18n();
  const [fullOutput, setFullOutput] = useState<string | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);
  const [fullError, setFullError] = useState<string | null>(null);

  const isPending = message.isPartial === true;
  const isError = message.cancelled || (message.exitCode !== undefined && message.exitCode !== 0);
  const fullOutputUrl = sessionId && message.fullOutputPath
    ? `/api/agent/${encodeURIComponent(sessionId)}/bash-output?path=${encodeURIComponent(message.fullOutputPath)}`
    : null;
  const fullShown = fullOutput !== null;
  const displayOutput = fullOutput ?? message.output;

  async function loadFullOutput() {
    if (!fullOutputUrl) return;
    setLoadingFull(true);
    setFullError(null);
    try {
      const res = await fetch(fullOutputUrl);
      const d = await res.json().catch(() => null) as { success?: boolean; data?: { output?: string } } | null;
      if (d?.success) {
        setFullOutput(d.data?.output ?? "");
      } else {
        // 413: past the inline limit, the download still streams it.
        setFullError(t(res.status === 413 ? "chat.fullOutputTooLarge" : "chat.fullOutputUnavailable"));
      }
    } catch {
      setFullError(t("chat.fullOutputUnavailable"));
    } finally {
      setLoadingFull(false);
    }
  }

  // Reuse the existing ToolCallBlock so user-run bash looks identical to an
  // agent-run bash tool call: same header, collapse behavior, result pane.
  // Synthesize an equivalent ToolCallContent + ToolResultMessage pair.
  const toolName = message.excludeFromContext ? "bash (local)" : "bash";
  const block: ToolCallContent = {
    type: "toolCall",
    toolCallId: `bash-${message.timestamp ?? ""}`,
    toolName,
    input: { command: message.command },
  };
  const result: ToolResultMessage | undefined = isPending
    ? undefined
    : {
        role: "toolResult",
        toolCallId: block.toolCallId,
        toolName,
        content: displayOutput ? [{
          type: "text",
          text: displayOutput,
          deferredUrl: fullOutput === null ? message.deferredOutputUrl : undefined,
          originalBytes: message.originalOutputBytes,
        }] : [],
        isError,
        timestamp: message.timestamp,
      };

  // pi keeps the end of a long output (2000 lines or 50KB) and writes all of it
  // to a temp file. The card's result is that end, so the line under it says so
  // and offers the rest, or says why pi could not save it, as pi's
  // `bashTruncationNote()`. It sits inside the expanded card: loading the file
  // changes the text right above it.
  const linkStyle: CSSProperties = { color: "var(--accent)", fontSize: 11, textDecoration: "underline" };
  const truncationNote = fullError
    ?? (fullShown ? t("chat.fullOutputShown")
      : !fullOutputUrl && message.fullOutputError ? t("chat.fullOutputNotSaved", { error: message.fullOutputError })
      : t("chat.outputTruncated"));
  const fullOutputFooter = message.truncated ? (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "baseline",
        gap: "2px 10px",
        padding: "5px 10px",
        fontSize: 11,
        color: "var(--text-dim)",
        borderTop: `1px solid ${isError ? "rgba(248,113,113,0.3)" : "rgba(34,197,94,0.15)"}`,
      }}
    >
      <span role="status">{truncationNote}</span>
      {fullOutputUrl && !fullShown && (
        <button
          type="button"
          onClick={loadFullOutput}
          disabled={loadingFull}
          style={{ ...linkStyle, background: "none", border: "none", cursor: loadingFull ? "default" : "pointer", padding: 0 }}
        >
          {loadingFull ? t("chat.loadingFullOutput") : t("chat.viewFullOutput")}
        </button>
      )}
      {fullOutputUrl && (
        <a href={`${fullOutputUrl}&download=1`} style={linkStyle}>
          {t("chat.downloadFullOutput")}
        </a>
      )}
    </div>
  ) : null;

  // No top margin: transcript rows keep their margins inside (useSkipOffscreenRows),
  // so the row above already ends in its gap.
  return (
    <div style={{ marginBottom: 6 }}>
      <ToolCallBlock block={block} result={result} resultFooter={fullOutputFooter}
        timing={message.toolTiming ?? (isPending && message.timestamp !== undefined ? { startedAt: message.timestamp } : undefined)}
        timingRunning={isPending} />
    </div>
  );
}
