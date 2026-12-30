"use client";

import React, { memo, useRef, useState, useCallback, useEffect, useLayoutEffect, useMemo, useImperativeHandle, forwardRef, KeyboardEvent } from "react";
import type { BuiltinSlashCommandResult, CompactResultInfo, QueuedMessages, SlashCommandInfo } from "@/hooks/useAgentSession";
import type { ModelSelectionViewActions, ModelSelectionViewState } from "@/lib/model-selection-types";
import type { ModelsDataDiagnostic } from "@/lib/model-types";
import type { WorktreeInfo } from "@/lib/types";
import type { SkillsResponse } from "@/lib/api-types";
import type { SessionInfo, UserMessage } from "@/lib/types";
import {
  clearDraft,
  createDraftFromUserMessage,
  getDraft,
  holdStoredDraft,
  notifyRecalledDraft,
  recallRevision,
  rekeyDraft as rekeyStoredDraft,
  restoreLateDraftSubmission,
  setDraft,
  subscribeRecalledDraft,
  type ChatDraft,
  type ChatDraftImage,
} from "@/lib/draft-store";
import type { QueuedMessage } from "@/lib/queued-messages";
import { applySlashSelection, findSlashQuery } from "@/lib/slash-command";
import {
  MAX_ATTACHED_IMAGE_BYTES,
  MAX_ATTACHED_IMAGES,
  isBase64ImageWithinLimits,
} from "@/lib/image-attachments";
import {
  AT_RESULT_LIMIT,
  buildEntriesFromFiles, buildAtInsertText, extractAtQuery, filterFileEntries, narrowPathListing,
  type AtQueryMatch, type FileIndexEntry, type PathListingResponse,
} from "@/lib/file-fuzzy";
import { isOutsideCwdPathQuery, lastPathSeparator } from "@/lib/at-path";
import { useDebouncedQuery } from "@/hooks/useDebouncedQuery";
import { LazyFileMentionPalette, LazyHistoryPalette, LazyMessageStash, LazySlashPalette } from "./lazy";
import { buildSlashCommandLayout, getSlashDescription, SLASH_SOURCE_ORDER, type SlashCommandPaletteItem } from "@/lib/slash-command-palette";
import { extractHashQuery, filterSessionEntries, HASH_RESULT_LIMIT, type HashQueryMatch } from "@/lib/session-fuzzy";
import {
  canAddSessionReference,
  referenceTitle,
  withSessionReferences,
  type SessionReferenceTarget,
} from "@/lib/session-reference-target";
import { formatShortRelativeTime } from "@/lib/i18n/format";
import { getMarkdownListContinuation, getMarkdownListIndentEdit } from "@/lib/markdown-list-continuation";
import { isInterruptKey } from "@/lib/interrupt-key";
import { quoteSeparator } from "@/lib/quoted-selection";
import { isBareMcpCommand, isBuiltinMcpCommand } from "@/lib/mcp-command";
import { DismissButton } from "./DismissButton";
import { FolderIcon, getFileIcon } from "./FileIcons";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useEnterSendMode } from "@/hooks/useEnterSendMode";
import { useI18n } from "@/hooks/useI18n";
import { readClipboardImageFiles, readServerClipboardImageFiles } from "@/lib/clipboard-image";
import { useOptimisticInputSubmission, type OptimisticInputSnapshot } from "@/hooks/useOptimisticInputSubmission";
import { prependSubmittedInput } from "@/lib/optimistic-input-submission";
import { ModelPicker, type ModelPickerOption } from "./ModelPicker";
import { ComposerStopButton, ComposerTopUtilities, FastModeControl, InputControls, MobileComposerMenu, ThinkingControl } from "./InputControls";
import { ComposerContextPill } from "./ComposerContextPill";
import { ContextUsageIndicator, type ContextUsageSnapshot } from "./ContextUsageIndicator";
import { formatCompactCount } from "@/lib/session-stats-format";
import type { SessionStatsInfo } from "@/lib/pi-types";
import type { StashedContent } from "@/lib/message-stash-protocol";
import { ImagePreview } from "./ImagePreview";
import { useChatAppearance } from "@/hooks/useChatAppearance";
import { useFontPreferences } from "@/hooks/useFontPreferences";
import type { ToolPreset } from "@/lib/tool-presets";

export interface AttachedImage {
  data: string;   // base64, no prefix
  mimeType: string;
  previewUrl: string; // object URL for display
}

const ANCHORED_MENU_GAP = 8;

export function getUpwardMenuMaxHeight(menuBottom: number, visibleTop: number, gap = ANCHORED_MENU_GAP): number {
  return Math.max(0, Math.floor(menuBottom - visibleTop - gap));
}

export function cycleListIndex(index: number, length: number, delta: number): number {
  if (length <= 0) return 0;
  return ((index + delta) % length + length) % length;
}

interface Props {
  // 返回 false 表示当前状态未接收消息，保留草稿避免用户输入丢失。
  onSend: (message: string, images?: AttachedImage[], fromStash?: boolean) => boolean | void | Promise<boolean | void>;
  sendError?: string | null;
  onAbort: () => void;
  onScrollTranscript?: (direction: "up" | "down") => void;
  onQueuedSubmit?: (message: string, mode: "steer" | "followUp", images?: AttachedImage[], fromStash?: boolean) => Promise<boolean>;
  /** Sends the draft to a new side chat instead of the running agent. */
  onSideChat?: (message: string) => void;
  isStreaming: boolean;
  /** 仅包含文本输入和发送按钮，不显示会话级控件与外边距。 */
  compact?: boolean;
  creationSettingsLocked?: boolean;
  /** runtime 已就绪但扩展绑定未完成：显式等待，不允许静默排队发送。 */
  extensionsInitializing?: boolean;
  modelState: ModelSelectionViewState;
  modelActions: ModelSelectionViewActions;
  /** The session's folder, when it no longer exists (moved or renamed): said instead of a model error (#1422). */
  missingCwd?: string | null;
  /** Fork the session into another folder: offered while `missingCwd` is shown and the session can be forked. */
  onForkMissingCwd?: () => void;
  /** Every available model, once loaded for the selector's "all" scope. */
  allModelList?: { id: string; name: string; provider: string; providerName?: string }[] | null;
  /** Set only while `enabledModels` narrows the list: loads `allModelList`. */
  onLoadAllModels?: () => void;
  contextUsage?: ContextUsageSnapshot | null;
  sessionStats?: SessionStatsInfo | null;
  onCompact?: () => void;
  onAbortCompaction?: () => void;
  isCompacting?: boolean;
  compactError?: string | null;
  onDismissCompactError?: () => void;
  compactResult?: CompactResultInfo | null;
  toolPreset?: ToolPreset;
  customToolNames?: readonly string[] | null;
  activeToolNames?: readonly string[];
  pinnedToolNames?: readonly string[] | null;
  toolSelectionKnown?: boolean;
  /** 上一次工具切换还没落地：候选名单仍是旧的，这时再点会用它算出一份过时的请求。 */
  toolSelectionPending?: boolean;
  onToolPresetChange?: (preset: ToolPreset, customNames?: string[] | null) => void;
  /** 打开只读工具菜单前重读激活名单（运行中扩展、Shadow 开关都会改服务端那边的工具）。 */
  onRefreshTools?: () => void;
  retryInfo?: { attempt: number; maxAttempts: number; errorMessage?: string } | null;
  queuedMessages?: QueuedMessages | null;
  inputHistory?: string[];
  onRecallQueue?: () => void;
  slashCommands?: SlashCommandInfo[];
  slashCommandsLoading?: boolean;
  /**
   * An extension's dialog or panel is open over the chat. Its layer sits under the composer's
   * menus, so the history, `/` and `@` menus hide meanwhile and come back once it closes: typing
   * `/` in a fresh composer is what shows a dialog session_start asks (#1678).
   */
  extensionUiOpen?: boolean;
  onLoadSlashCommands?: () => Promise<SlashCommandInfo[]> | SlashCommandInfo[];
  onGetArgumentCompletions?: (name: string, prefix: string, signal: AbortSignal) => Promise<Array<{ value: string; label: string; description?: string }> | null>;
  onBuiltinCommand?: (message: string) => Promise<BuiltinSlashCommandResult>;
  soundEnabled?: boolean;
  onSoundToggle?: () => void;
  onAudioUnlock?: () => void;
  notificationEnabled?: boolean;
  notificationPermission?: NotificationPermission | "unsupported";
  onNotificationToggle?: () => void;
  draftKey?: string;
  /** Session working directory — enables the @ file autocomplete menu */
  cwd?: string | null;
  stashSession?: { id: string; label: string };
  stashSendDisabled?: boolean;
  /** 新会话可选的 worktree 列表；已有会话不显示此选择器。 */
  newSessionWorktrees?: WorktreeInfo[];
  newSessionCwd?: string | null;
  onNewSessionCwdChange?: (cwd: string) => void;
  /** Files picked with the attach button, handled like files dropped onto the chat. Without it the button takes images only. */
  onAttachFiles?: (files: File[]) => void;
  /** 输入框正上方左侧毛玻璃上下文条（文件夹 + 分支 + Worktree），与右侧 ComposerTopUtilities 同排。 */
  leadingTopToolbar?: React.ReactNode;
  /**
   * 移动端已有会话：输入框收成一行（左侧 + 展开附件/模型/思考强度），框下一行小字给出
   * 模型、上下文用量和「更多」。新会话仍然展开，选模型是发第一条消息前要做的事。
   */
  mobileCollapsibleControls?: boolean;
}

export interface ChatInputHandle {
  replaceMessage: (message: UserMessage) => void;
  insertText: (text: string) => void;
  /** Add a quoted session's chip: the sidebar's "Insert into chat", a dragged row, or the picker. */
  addSessionReference: (reference: SessionReferenceTarget) => void;
  /** An extension's `setEditorText()`: the draft becomes `text`, as pi's editor `setText()` does (undoable). */
  setText: (text: string) => void;
  /** An extension's `pasteToEditor()`: `text` at the caret as typed, like a paste. */
  pasteText: (text: string) => void;
  /** Insert at the caret as a paragraph of its own: a blockquote must start a line. */
  insertQuote: (text: string) => void;
  insertIfEmpty: (text: string) => void;
  prependText: (text: string) => void;
  prependDraft: (draft: ChatDraft) => void;
  addImages: (files: File[]) => void;
  /** 首条消息获服务端确认、临时会话升级前同步清空输入与草稿。 */
  clearAcceptedPrompt: () => void;
  /** 保存尚未落盘的新输入并交出旧草稿键，防止 key 切换时把已迁移内容写回。 */
  prepareDraftKeyChange: (sourceKey: string) => void;
  focus: () => void;
}

const COMPOSITION_END_ENTER_GRACE_MS = 100;
/** 输入框高度上限：至少 200px，随视口高度增长到 30%，与 pi TUI 编辑器一致（#1964）。 */
export const COMPOSER_MAX_HEIGHT = "max(200px, calc(var(--app-viewport-height, 100dvh) * 0.3))";
const COMPOSER_MIN_CAP = 200;
/** 每个页面只在首次加载时把焦点放进主输入框一次（#1978）。 */
let composerFocusedOnPageLoad = false;
/** 超过此长度的纯文本粘贴改为 TXT 条目，避免 textarea 参与大文本渲染。 */
const TEXT_ATTACHMENT_THRESHOLD = 10_000;
const MODEL_OPTION_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export interface ArgumentCompletionTarget {
  commandName: string;
  prefix: string;
  start: number;
  end: number;
}

export function argumentCompletionSnapshotKey(value: string, start: number, end: number, draftKey: string | undefined): string {
  return JSON.stringify([value, start, end, draftKey]);
}

export function argumentCompletionSnapshotIsCurrent(storedSnapshot: string | null, currentSnapshot: string | null): boolean {
  return storedSnapshot !== null && storedSnapshot === currentSnapshot;
}

export function argumentCompletionIsSuppressed(snapshot: string, suppressedSnapshot: string | null): boolean {
  return snapshot === suppressedSnapshot;
}

export function ownsArgumentCompletionRequest(
  requestId: number,
  currentRequestId: number,
  controller: AbortController,
  currentController: AbortController | null,
): boolean {
  return requestId === currentRequestId && controller === currentController;
}

export function argumentCompletionOwnsEscape(input: {
  visibleResults: boolean;
  pendingRequest: boolean;
  snapshot: string | null;
  suppressedSnapshot: string | null;
}): boolean {
  return input.visibleResults || (input.pendingRequest && input.snapshot !== null && input.suppressedSnapshot !== input.snapshot);
}

export function getArgumentCompletionTarget(value: string, caret: number): ArgumentCompletionTarget | null {
  const beforeCaret = value.slice(0, caret);
  const leadingTrim = beforeCaret.length - beforeCaret.trimStart().length;
  const commandText = beforeCaret.trimStart();
  if (!commandText.startsWith("/")) return null;
  const separator = commandText.indexOf(" ");
  if (separator <= 0) return null;
  return {
    commandName: commandText.slice(1, separator),
    prefix: commandText.slice(separator + 1),
    start: leadingTrim + separator + 1,
    end: caret,
  };
}

export function replaceArgumentCompletion(
  textarea: HTMLTextAreaElement,
  target: ArgumentCompletionTarget,
  value: string,
  draftKey: string | undefined,
  afterNativeInput: (snapshot: string) => void,
): string {
  replaceTextareaRange(textarea, target.start, target.end, value);
  const snapshot = argumentCompletionSnapshotKey(textarea.value, textarea.selectionStart, textarea.selectionEnd, draftKey);
  afterNativeInput(snapshot);
  return snapshot;
}

// Plain replacement for when execCommand is unavailable or refuses: no undo
// entry, but the mention still lands and React's onChange still fires.
function setTextareaRange(textarea: HTMLTextAreaElement, start: number, end: number, text: string): void {
  textarea.setRangeText(text, start, end, "end");
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

// Replace [start, end) with `text` as native edits so the textarea's own
// undo/redo history records them. With a collapsed caret inside the range the
// typed prefix is deleted and the tail forward-deleted, so undo returns to
// what the user had typed.
export function replaceTextareaRange(
  textarea: HTMLTextAreaElement,
  start: number,
  end: number,
  text: string,
  cursorOffset = text.length,
): void {
  const selectionStart = textarea.selectionStart;
  const selectionEnd = textarea.selectionEnd;
  textarea.focus();

  if (selectionStart === selectionEnd && start <= selectionStart && end >= selectionEnd) {
    const finalLength = textarea.value.length - (end - start) + text.length;
    for (let edits = selectionStart - start; edits > 0 && textarea.selectionStart > start; edits--) {
      if (!document.execCommand("delete")) break;
    }
    if (document.execCommand("insertText", false, text)) {
      for (let edits = end - selectionEnd; edits > 0 && textarea.value.length > finalLength; edits--) {
        if (!document.execCommand("forwardDelete")) break;
      }
    } else {
      // Whatever prefix the deletes left is still in [start, caret); the tail is untouched.
      setTextareaRange(textarea, start, textarea.selectionStart + (end - selectionEnd), text);
    }
  } else {
    textarea.setSelectionRange(start, end);
    if (!document.execCommand("insertText", false, text)) setTextareaRange(textarea, start, end, text);
  }

  if (cursorOffset !== text.length) {
    textarea.setSelectionRange(start + cursorOffset, start + cursorOffset);
  }
}

/** 取输入框实际解析出的 max-height；没有窗口或不是具体长度时退回 200px。 */
function composerHeightCap(ta: HTMLTextAreaElement): number {
  const view = ta.ownerDocument?.defaultView;
  const cap = view ? Number.parseFloat(view.getComputedStyle(ta).maxHeight) : Number.NaN;
  return Number.isFinite(cap) ? cap : COMPOSER_MIN_CAP;
}

/**
 * 输入框自动增高：按文本高度撑开，但不超过 CSS 解析出的 max-height（COMPOSER_MAX_HEIGHT，至少 200px），
 * 超过上限才显示滚动条。
 *
 * 高度从文本值计算而不是从 scrollHeight：换行后的占位文案也算进 scrollHeight，
 * 空输入框不应被占位文案撑高。只有真正输入的文字才滚动，占位文案溢出时直接裁掉。
 *
 * "auto" 步骤会把 scrollTop 归零，所以先保存浏览器为光标滚到的位置，最后恢复；末尾光标滚到底。
 */
export function autoGrowTextarea(ta: HTMLTextAreaElement): void {
  // "auto" 会完整展开文本并把 scrollTop 归零，先保存输入时浏览器给光标滚到的位置，
  // 否则达到上限后光标又会被藏起来。
  const scrollTop = ta.scrollTop;
  const cap = composerHeightCap(ta);
  ta.style.height = "auto";
  ta.style.height = `${ta.value ? Math.min(ta.scrollHeight, cap) : ta.clientHeight}px`;
  ta.style.overflowY = ta.value && ta.scrollHeight > ta.clientHeight ? "auto" : "hidden";
  ta.scrollTop = scrollTop;
  // 没有按键的重新换行（运行中的按钮挤窄输入框、字体变化）不会带来浏览器光标滚动，
  // 旧偏移可能让末尾光标落到可视区下方。
  if (ta.value) scrollTextareaCaretIntoView(ta);
}

/**
 * A programmatic value change (history restore, draft restore, follow-up
 * prepend, pasted markdown) moves the caret without a native edit, so nothing
 * scrolls it into view. A textarea cannot report its caret's pixel position,
 * so only the common case is handled: a caret at the very end scrolls an
 * overflowing box to its bottom.
 */
export function scrollTextareaCaretIntoView(ta: HTMLTextAreaElement): void {
  if (ta.selectionEnd === ta.value.length) ta.scrollTop = ta.scrollHeight;
}

function getVisibleTopBoundary(element: HTMLElement): number {
  let visibleTop = window.visualViewport?.offsetTop ?? 0;

  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const overflowY = window.getComputedStyle(parent).overflowY;
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "hidden" || overflowY === "clip") {
      visibleTop = Math.max(visibleTop, parent.getBoundingClientRect().top + parent.clientTop);
    }
  }

  return visibleTop;
}

function subscribeUpwardMenuMaxHeight(
  menu: HTMLElement,
  onChange: (height: number) => void,
): () => void {
  let frameId: number | null = null;
  const update = () => {
    frameId = null;
    onChange(getUpwardMenuMaxHeight(
      menu.getBoundingClientRect().bottom,
      getVisibleTopBoundary(menu),
    ));
  };
  const scheduleUpdate = () => {
    if (frameId !== null) cancelAnimationFrame(frameId);
    frameId = requestAnimationFrame(update);
  };

  update();
  const parent = menu.parentElement;
  const layoutContainer = parent?.parentElement;
  const anchorObserver = typeof ResizeObserver === "undefined" || !parent
    ? null
    : new ResizeObserver(scheduleUpdate);
  if (parent) anchorObserver?.observe(parent);
  if (layoutContainer) anchorObserver?.observe(layoutContainer);
  const viewport = window.visualViewport;
  viewport?.addEventListener("resize", scheduleUpdate);
  viewport?.addEventListener("scroll", scheduleUpdate);
  window.addEventListener("resize", scheduleUpdate);
  window.addEventListener("scroll", scheduleUpdate, true);

  return () => {
    anchorObserver?.disconnect();
    viewport?.removeEventListener("resize", scheduleUpdate);
    viewport?.removeEventListener("scroll", scheduleUpdate);
    window.removeEventListener("resize", scheduleUpdate);
    window.removeEventListener("scroll", scheduleUpdate, true);
    if (frameId !== null) cancelAnimationFrame(frameId);
  };
}

const BUILTIN_SLASH_COMMANDS: SlashCommandPaletteItem[] = [
  { name: "compact", description: "chat.commandCompact", source: "builtin" },
  { name: "reload", description: "chat.commandReload", source: "builtin" },
  { name: "name", description: "chat.commandName", source: "builtin" },
  { name: "session", description: "chat.commandSession", source: "builtin", availableWhileStreaming: true },
  { name: "copy", description: "chat.commandCopy", source: "builtin", availableWhileStreaming: true },
  { name: "clone", description: "chat.commandClone", source: "builtin" },
  // A side chat forks the session while it runs (ADR 0007): the primary use
  // case is a side question during a long parent run, so it must be offered
  // mid-stream. The fork is file-level, never touching the running agent.
  { name: "side", description: "chat.commandSide", source: "builtin", availableWhileStreaming: true },
];

function getBuiltinSlashCommand(message: string): SlashCommandPaletteItem | undefined {
  const match = message.trim().match(/^\/([^\s]+)(?:\s|$)/);
  if (!match) return undefined;
  return BUILTIN_SLASH_COMMANDS.find((command) => command.name === match[1]);
}

export function canRunBuiltinSlashCommandWhileStreaming(message: string): boolean {
  return getBuiltinSlashCommand(message)?.availableWhileStreaming === true;
}

/**
 * Whether a message sent while a run streams goes to the built-in handler
 * first: a built-in that may run then, or a bare `/mcp`, which opens
 * Settings › MCP when pi's built-in MCP extension owns it (useAgentSession)
 * and is otherwise sent as before.
 */
export function offersBuiltinSlashCommandWhileStreaming(message: string): boolean {
  return canRunBuiltinSlashCommandWhileStreaming(message) || isBareMcpCommand(message);
}

export function isExactSlashCommand(message: string, command: SlashCommandPaletteItem): boolean {
  return command.source === "builtin" && message.trim() === `/${command.name}`;
}

/**
 * Whether Enter on the highlighted palette entry submits the message rather
 * than completing it to "/name ": a built-in typed in full (while a run
 * streams, only one that may run then), or a bare `/mcp` on pi's built-in
 * `/mcp`, which opens Settings › MCP at once, as it does before the command
 * list has loaded. Every other extension command still takes a second Enter.
 */
export function submitsSlashCommandOnEnter(message: string, command: SlashCommandPaletteItem, isStreaming: boolean): boolean {
  if (command.source === "builtin") {
    return isExactSlashCommand(message, command) && (!isStreaming || command.availableWhileStreaming === true);
  }
  return isBuiltinMcpCommand(command) && isBareMcpCommand(message);
}

export { isRunEndStrayClick, RUN_END_CLICK_GUARD_MS } from "@/lib/run-end-click";

export function canClearBuiltinCommandInput(message: string, imageCount: number, submittedMessage: string): boolean {
  return imageCount === 0 && message.trim() === submittedMessage;
}

/** 手机始终给操作按钮独立一行，避免开始/结束输出时改变正文宽度和输入卡片高度。 */
export function stacksComposerLayout(compact: boolean, isMobile: boolean): boolean {
  return compact || isMobile;
}

// pi's TUI matches a skill by its bare name (pi-tui's
// CombinedAutocompleteProvider), so `/copy` finds `skill:copy-text` by prefix;
// the full `skill:<name>` still matches a query that spells the prefix.
function slashMatchRank(command: SlashCommandPaletteItem, query: string): number {
  const name = command.name.toLowerCase();
  const bareName = command.source === "skill" && name.startsWith("skill:") ? name.slice("skill:".length) : name;
  if (bareName === query || name === query) return 0;
  if (bareName.startsWith(query) || name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  return 3;
}


/**
 * The palette's matches for a lower-cased query. pi's TUI matches names only;
 * the palette searches descriptions too, but only when no name matches, so
 * `/copy` lists the built-in, not every skill whose description says "copy".
 */
export function filterSlashCommands(
  commands: SlashCommandPaletteItem[],
  query: string,
  t: (key: string) => string,
): SlashCommandPaletteItem[] {
  const ranked = commands.map((command) => ({ command, rank: slashMatchRank(command, query) }));
  const byName = ranked.filter(({ rank }) => rank < 3);
  const matches = byName.length > 0
    ? byName
    : ranked.filter(({ command }) => getSlashDescription(command, t).toLowerCase().includes(query));
  return matches
    .sort((a, b) => a.rank - b.rank
      || SLASH_SOURCE_ORDER[a.command.source] - SLASH_SOURCE_ORDER[b.command.source]
      || MODEL_OPTION_COLLATOR.compare(a.command.name, b.command.name))
    .map(({ command }) => command);
}

function imageToDraftImage(image: AttachedImage): ChatDraftImage {
  return { data: image.data, mimeType: image.mimeType };
}

function draftImageToAttachedImage(image: ChatDraftImage): AttachedImage {
  return {
    ...image,
    previewUrl: `data:${image.mimeType};base64,${image.data}`,
  };
}

function draftImagesToAttachedImages(images: ChatDraftImage[] | undefined): AttachedImage[] {
  return (images ?? [])
    .filter(isBase64ImageWithinLimits)
    // 多条排队消息移回后可能超过单次上传限制；恢复草稿不能截断已有图片。
    .map(draftImageToAttachedImage);
}

function revokeImagePreview(image: AttachedImage): void {
  if (image.previewUrl.startsWith("blob:")) {
    URL.revokeObjectURL(image.previewUrl);
  }
}

function QueuedMessageRow({ kind, message }: { kind: "steer" | "follow-up"; message: QueuedMessage }) {
  const { t } = useI18n();
  const text = message.text;
  const imageLabel = t("chat.queuedImages", { count: message.images.length });
  return (
    <div
      title={text}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "3px 10px",
        fontSize: 12,
        color: "var(--text-muted)",
        minWidth: 0,
      }}
    >
      <span
        style={{
          flexShrink: 0,
          fontSize: 10,
          fontFamily: "var(--font-mono)",
          padding: "1px 7px",
          borderRadius: 999,
          border: `1px solid ${kind === "steer" ? "color-mix(in srgb, var(--accent) 45%, transparent)" : "var(--border)"}`,
          color: kind === "steer" ? "var(--accent)" : "var(--text-dim)",
        }}
      >
        {kind}
      </span>
      <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{text}</span>
      {message.images.length > 0 && (
        <span title={imageLabel} style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0, color: "var(--text-muted)" }}>
          <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="2" />
            <circle cx="8.5" cy="8.5" r="1.5" />
            <polyline points="21 15 16 10 5 21" />
          </svg>
          {imageLabel}
        </span>
      )}
    </div>
  );
}

function ModelNoticeBanner({ tone, title, body, onClose, children }: { tone: "error" | "warning"; title: string; body: string; onClose?: () => void; children?: React.ReactNode }) {
  const { t } = useI18n();
  const color = tone === "error" ? "239,68,68" : "234,179,8";
  return (
    <div
      role="alert"
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 8,
        maxHeight: 120,
        marginBottom: 8,
        padding: "7px 10px",
        overflowY: "auto",
        border: `1px solid rgba(${color},0.3)`,
        borderRadius: 6,
        background: `rgba(${color},0.07)`,
        color: `rgb(${color})`,
        fontSize: 11,
        lineHeight: 1.45,
      }}
    >
      <svg
        width="13"
        height="13"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ flexShrink: 0, marginTop: 1 }}
        aria-hidden="true"
      >
        <path d="M10.3 2.9 1.8 17a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 2.9a2 2 0 0 0-3.4 0Z" />
        <line x1="12" y1="9" x2="12" y2="13" />
        <line x1="12" y1="17" x2="12.01" y2="17" />
      </svg>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ fontWeight: 600 }}>{title}</div>
        <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{body}</div>
        {children}
      </div>
      {onClose && (
        <button
          type="button"
          onClick={onClose}
          aria-label={t("sidebar.dismiss")}
          style={{
            flexShrink: 0,
            background: "none",
            border: "none",
            padding: "0 2px",
            cursor: "pointer",
            color: "inherit",
            opacity: 0.7,
            fontSize: 13,
            lineHeight: 1,
          }}
        >
          ×
        </button>
      )}
    </div>
  );
}

/**
 * The session's folder no longer exists: nothing was sent, and no model was asked (#1422).
 * `onFork` offers pi's Fork (pi 1.5.2): the session copied into a folder that exists.
 */
export function MissingCwdBanner({ cwd, onFork }: { cwd?: string | null; onFork?: () => void }) {
  const { t } = useI18n();
  if (!cwd) return null;
  return (
    <ModelNoticeBanner tone="error" title={t("chat.cwdMissingTitle")} body={t("chat.cwdMissingBody", { cwd })}>
      {onFork && (
        <button
          type="button"
          onClick={onFork}
          style={{
            display: "block",
            marginTop: 6,
            padding: "2px 8px",
            border: "1px solid currentColor",
            borderRadius: 5,
            background: "transparent",
            color: "inherit",
            cursor: "pointer",
            font: "inherit",
          }}
        >
          {t("chat.cwdMissingFork")}
        </button>
      )}
    </ModelNoticeBanner>
  );
}

export function ModelErrorBanner({ error }: { error?: string | null }) {
  const { t } = useI18n();
  if (!error) return null;
  return <ModelNoticeBanner tone="error" title={t("chat.modelError")} body={error} />;
}

/** True when the selected model is known to accept image input (#584). Unknown modality info never blocks the user. */
export function modelSupportsImageInput(
  model: { provider: string; modelId: string } | null | undefined,
  modelList: { id: string; name: string; provider: string; providerName?: string; input?: string[] }[] | undefined
): boolean {
  if (!model) return true;
  const entry = modelList?.find((m) => m.provider === model.provider && m.id === model.modelId);
  if (!entry || !entry.input) return true;
  return entry.input.includes("image");
}

/** Surfaces `enabledModels` patterns that matched nothing, so a typo is visible (#307). */
export function ModelScopeWarningBanner({ warnings }: { warnings?: string[] }) {
  const { t } = useI18n();
  if (!warnings || warnings.length === 0) return null;
  return (
    <ModelNoticeBanner
      tone="warning"
      title={warnings.length > 1 ? t("chat.modelScopeWarnings") : t("chat.modelScopeWarning")}
      body={warnings.join("\n")}
    />
  );
}

// Keep the slash and argument-completion palettes visually consistent.
function paletteShellStyle(maxHeight: string): React.CSSProperties {
  return {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: "calc(100% + 8px)",
    zIndex: 120,
    background: "var(--bg)",
    border: "1px solid var(--border)",
    borderRadius: 8,
    boxShadow: "0 -6px 20px rgba(0,0,0,0.12)",
    overflow: "hidden",
    boxSizing: "border-box",
    display: "flex",
    flexDirection: "column",
    maxHeight,
  };
}

function paletteHeaderStyle(): React.CSSProperties {
  return {
    padding: "8px 10px",
    borderBottom: "1px solid var(--border)",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    fontSize: 11,
    color: "var(--text-dim)",
    flexShrink: 0,
  };
}

function paletteCardStyle(active: boolean): React.CSSProperties {
  return {
    width: "100%",
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: 4,
    justifyContent: "center",
    padding: "8px 10px",
    border: `1px solid ${active ? "var(--accent)" : "var(--border)"}`,
    borderRadius: 7,
    background: active ? "var(--bg-selected)" : "var(--bg-panel)",
    color: "var(--text)",
    cursor: "pointer",
    textAlign: "left",
    boxShadow: active ? "0 0 0 1px color-mix(in srgb, var(--accent) 28%, transparent)" : "none",
  };
}

export function ModelDataDiagnosticBanner({ diagnostics }: { diagnostics?: ModelsDataDiagnostic[] }) {
  const { t } = useI18n();
  if (!diagnostics?.length) return null;
  const messages = diagnostics.map((diagnostic) => {
    const params = { model: diagnostic.modelKey, level: diagnostic.level };
    if (diagnostic.code === "unknown-map-level") return t("chat.modelUnknownThinkingMapLevel", params);
    if (diagnostic.code === "unknown-pin") return t("chat.modelUnknownThinkingPin", params);
    return t("chat.modelUnknownThinkingLevel", params);
  });
  return <ModelNoticeBanner tone="warning" title={t("chat.modelDataWarning")} body={messages.join("\n")} />;
}

/** 显式路径列表与其它输入补全共用同一套真实可见空间测量。 */
function useComposerPaletteHeight(
  open: boolean,
  content: unknown,
  onDraftMaxHeightChange?: (height: number | null) => void,
) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const palette = ref.current;
    const anchor = palette?.parentElement;
    const chat = palette?.closest<HTMLElement>(".chat-window");
    if (!open || !palette || !anchor || !chat) return;
    const viewport = window.visualViewport;
    const header = palette.firstElementChild;
    const body = palette.lastElementChild;
    const option = body?.querySelector("button");
    let frame: number | null = null;
    const update = () => {
      frame = null;
      const top = Math.max(chat.getBoundingClientRect().top, viewport?.offsetTop ?? 0);
      const available = anchor.getBoundingClientRect().top - top - 8;
      const textarea = anchor.querySelector<HTMLTextAreaElement>(".chat-input-textarea");
      if (textarea && header && body && onDraftMaxHeightChange) {
        const padding = parseFloat(getComputedStyle(body).paddingBottom) || 0;
        // 加回 scrollTop，避免滚动列表时把第一条结果的屏幕位置误当成所需高度。
        const optionBottom = option
          ? option.getBoundingClientRect().bottom - body.getBoundingClientRect().top + body.scrollTop
          : 40;
        const required = header.getBoundingClientRect().height + Math.max(40, optionBottom + padding) + 2;
        const style = getComputedStyle(textarea);
        const minimum = Math.max(parseFloat(style.minHeight) || 24, parseFloat(style.lineHeight) || 24);
        // available + 输入框高度不随本次收缩变化，避免按短缺量反复收缩形成尺寸循环。
        onDraftMaxHeightChange(Math.max(minimum, Math.floor(available + textarea.getBoundingClientRect().height - required)));
      }
      palette.style.setProperty("--input-palette-height", `${Math.max(0, Math.floor(available))}px`);
    };
    const schedule = () => {
      if (frame === null) frame = requestAnimationFrame(update);
    };
    update();
    // 不在 ResizeObserver 回调里同步改变被观察的输入框布局。
    const observer = new ResizeObserver(schedule);
    observer.observe(chat);
    observer.observe(anchor);
    if (header) observer.observe(header);
    if (option) observer.observe(option);
    const shell = palette.closest(".chat-input-shell");
    if (shell) observer.observe(shell);
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    return () => {
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      onDraftMaxHeightChange?.(null);
    };
  }, [open, content, onDraftMaxHeightChange]);
  return ref;
}

interface PathMentionPaletteProps {
  matches: FileIndexEntry[];
  loading: boolean;
  /** 服务端返回的匹配总数（不只是展示的前 AT_RESULT_LIMIT 条）。 */
  matchCount: number;
  truncated: boolean;
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
  onSelect: (entry: FileIndexEntry) => void;
  onDraftMaxHeightChange?: (height: number | null) => void;
}

/** 显式路径（`../`、`~/`、绝对路径等）的 @ 目录列表菜单，样式与 FileMentionPalette 一致。 */
const PathMentionPalette = memo(function PathMentionPalette({
  matches, loading, matchCount, truncated, activeIndex, onActiveIndexChange, onSelect, onDraftMaxHeightChange,
}: PathMentionPaletteProps) {
  const { t } = useI18n();
  const paletteRef = useComposerPaletteHeight(true, matches, onDraftMaxHeightChange);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  useEffect(() => { itemRefs.current.length = matches.length; }, [matches.length]);
  useEffect(() => { itemRefs.current[activeIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [activeIndex]);
  const matchCountLabel = truncated
    ? t("chat.manyMatches", { count: matchCount })
    : matchCount === 1 ? t("chat.match") : t("chat.matches", { count: matchCount });
  return (
    <div className="file-mention-palette" ref={paletteRef} style={{ position: "absolute", left: 0, right: 0, bottom: "calc(100% + 8px)", zIndex: 120, background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 8, boxShadow: "0 -6px 20px rgba(0,0,0,0.12)", display: "flex", flexDirection: "column", overflow: "hidden", maxHeight: "min(48vh, 400px, var(--input-palette-height, 400px))" }}>
      <div style={{ flexShrink: 0, padding: "8px 10px", borderBottom: "1px solid var(--border)", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, fontSize: 11, color: "var(--text-dim)" }}>
        <span>{loading ? t("chat.loadingFiles") : t("chat.files", { label: matchCountLabel, hint: "" })}</span>
        <span style={{ fontFamily: "var(--font-mono)" }}>{t("chat.tabEnter")}</span>
      </div>
      <div style={{ minHeight: 0, maxHeight: "calc(min(48vh, 400px) - 34px)", overflowY: "auto", padding: 4 }}>
        {!loading && matches.length === 0 ? <div style={{ padding: "6px 8px", fontSize: 12, color: "var(--text-dim)" }}>{t("chat.noMatchingFiles")}</div> : matches.map((entry, index) => {
          const active = index === activeIndex;
          // Windows 路径按反斜杠拆分，保留输入时的分隔符样式。
          const name = entry.path.slice(lastPathSeparator(entry.path) + 1) || entry.path;
          const dirPrefix = entry.path.slice(0, entry.path.length - name.length);
          return <button key={`${entry.isDir ? "d" : "f"}:${entry.path}`} ref={(node) => { itemRefs.current[index] = node; }} type="button"
            onMouseDown={(event) => { event.preventDefault(); onSelect(entry); }} onMouseEnter={() => onActiveIndexChange(index)}
            style={{ width: "100%", display: "flex", alignItems: "center", gap: 8, padding: "6px 8px", border: "none", borderRadius: 6, background: active ? "var(--bg-selected)" : "none", color: "var(--text)", cursor: "pointer", textAlign: "left", fontSize: 12.5, fontFamily: "var(--font-mono)" }}>
            <span style={{ flexShrink: 0, display: "flex", alignItems: "center" }}>{entry.isDir ? <FolderIcon size={14} /> : getFileIcon(name, 14)}</span>
            <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {dirPrefix && <span style={{ color: "var(--text-dim)" }}>{dirPrefix}</span>}
              {name}
              {entry.isDir && <span style={{ color: "var(--text-dim)" }}>/</span>}
            </span>
          </button>;
        })}
      </div>
    </div>
  );
});

export const ChatInput = memo(forwardRef<ChatInputHandle, Props>(function ChatInput({
  onSend, sendError, onAbort, onScrollTranscript, onSideChat, onQueuedSubmit, isStreaming, creationSettingsLocked = false, extensionsInitializing = false, modelState, modelActions, missingCwd, onForkMissingCwd, allModelList, onLoadAllModels,
  contextUsage, sessionStats, onCompact, onAbortCompaction, isCompacting, compactError, onDismissCompactError, compactResult, toolPreset, customToolNames, activeToolNames, pinnedToolNames, toolSelectionKnown, toolSelectionPending, onToolPresetChange, onRefreshTools,
  retryInfo, queuedMessages, inputHistory = [], onRecallQueue,
  slashCommands, slashCommandsLoading, onLoadSlashCommands, onGetArgumentCompletions,
  extensionUiOpen = false,
  onBuiltinCommand,
  soundEnabled, onSoundToggle, onAudioUnlock, notificationEnabled, notificationPermission, onNotificationToggle,
  draftKey,
  cwd,
  stashSession, stashSendDisabled,
  newSessionWorktrees,
  newSessionCwd,
  onNewSessionCwdChange,
  onAttachFiles,
  leadingTopToolbar,
  mobileCollapsibleControls = false,
  compact = false,
}: Props, ref) {
  const { t, locale } = useI18n();
  const {
    error: modelError,
    scopeWarnings: modelScopeWarnings,
    dataDiagnostics: modelDataDiagnostics,
  } = modelState;
  const { changeModel: onModelChange, changeThinkingLevel: onThinkingLevelChange } = modelActions;
  const { fontSize, width } = useChatAppearance();
  const { ui: uiFontFamily, uiWeight } = useFontPreferences();
  const isMobile = useIsMobile();
  // The controls row under the composer: a finger's 44px on a phone.
  const controlSize = isMobile ? 44 : 32;
  const modelPickerOptions = useMemo<ModelPickerOption[]>(() => {
    if (modelState.list?.length) {
      return modelState.list.map((model) => ({ provider: model.provider, providerName: model.providerName, modelId: model.id, name: model.name }));
    }
    return Object.entries(modelState.names ?? {}).map(([modelId, name]) => ({
      provider: modelState.model?.provider ?? "unknown",
      modelId,
      name,
    }));
  }, [modelState.list, modelState.model?.provider, modelState.names]);
  const enterSendMode = useEnterSendMode();
  const [value, setValue] = useState(() => (draftKey ? getDraft(draftKey)?.value ?? "" : ""));
  const [queuedSubmitPending, setQueuedSubmitPending] = useState(false);
  // 移动端一行输入框的附件/模型/思考强度那一排是否展开（见 mobileCollapsibleControls）。
  const [mobileControlsOpen, setMobileControlsOpen] = useState(false);
  const [attachedImages, setAttachedImagesState] = useState<AttachedImage[]>(() => (
    draftKey ? draftImagesToAttachedImages(getDraft(draftKey)?.images) : []
  ));
  const [imageAttachmentError, setImageAttachmentError] = useState<string | null>(null);
  const [textAttachment, setTextAttachment] = useState(() => (
    draftKey ? getDraft(draftKey)?.textAttachment ?? null : null
  ));
  const [textPreviewOpen, setTextPreviewOpen] = useState(false);
  // Quoted sessions show as chips beside the images; their `[title](#session:id)`
  // tokens are written into the message only when it is sent (#1716).
  const [attachedReferences, setAttachedReferences] = useState<SessionReferenceTarget[]>(() => (
    draftKey ? getDraft(draftKey)?.references ?? [] : []
  ));
  const trimmedValue = value.trimStart();
  const bashMode = attachedImages.length === 0 && !textAttachment && attachedReferences.length === 0 && trimmedValue.startsWith("!");
  const bashExcluded = bashMode && trimmedValue.startsWith("!!");
  const [slashMenuOpen, setSlashMenuOpen] = useState(false);
  const [slashActiveIndex, setSlashActiveIndex] = useState(0);
  const [slashCursor, setSlashCursor] = useState<number | null>(null);
  const [argumentCompletions, setArgumentCompletions] = useState<Array<{ value: string; label: string; description?: string }>>([]);
  const argumentCompletionsRef = useRef(argumentCompletions);
  argumentCompletionsRef.current = argumentCompletions;
  const [argumentCompletionIndex, setArgumentCompletionIndex] = useState(0);
  const [argumentCompletionMaxHeight, setArgumentCompletionMaxHeight] = useState<number | null>(null);
  const [argumentCaretRevision, setArgumentCaretRevision] = useState(0);
  const [atQuery, setAtQuery] = useState<AtQueryMatch | null>(null);
  const [atMenuOpen, setAtMenuOpen] = useState(false);
  const [atActiveIndex, setAtActiveIndex] = useState(0);
  // # session autocomplete: like @ for files, but the completion inserts a
  // reference token whose transcript the server quotes at send time
  // (lib/session-reference.ts).
  const [hashQuery, setHashQuery] = useState<HashQueryMatch | null>(null);
  const [hashMenuOpen, setHashMenuOpen] = useState(false);
  const [hashMenuMaxHeight, setHashMenuMaxHeight] = useState<number | null>(null);
  const [hashActiveIndex, setHashActiveIndex] = useState(0);
  const [hashSessions, setHashSessions] = useState<SessionInfo[] | null>(null);
  const [hashLoading, setHashLoading] = useState(false);
  const [imageWarningDismissed, setImageWarningDismissed] = useState(false);
  const [historyMenuOpen, setHistoryMenuOpen] = useState(false);
  const [textareaMaxHeight, setTextareaMaxHeight] = useState<number | null>(null);
  const [historyActiveIndex, setHistoryActiveIndex] = useState(0);
  const [fileIndex, setFileIndex] = useState<{ cwd: string; entries: FileIndexEntry[]; truncated: boolean } | null>(null);
  const [fileIndexLoading, setFileIndexLoading] = useState(false);
  const [skillDormancyState, setSkillDormancyState] = useState<{
    cwd: string;
    values: Record<string, boolean>;
  } | null>(null);
  const skillDormancy = useMemo(() => (
    cwd && skillDormancyState?.cwd === cwd ? skillDormancyState.values : {}
  ), [cwd, skillDormancyState]);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const historyMenuRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const pendingPasteRef = useRef<object | null>(null);
  const slashCommandsRequestedRef = useRef(false);
  const argumentCompletionRequestRef = useRef(0);
  const argumentCompletionAbortRef = useRef<AbortController | null>(null);
  const argumentCompletionSnapshotRef = useRef<string | null>(null);
  const argumentCompletionRequestSnapshotRef = useRef<string | null>(null);
  const argumentCompletionSuppressedRef = useRef<string | null>(null);
  const slashItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const argumentCompletionItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const argumentCompletionMenuRef = useRef<HTMLDivElement>(null);
  const hashMenuRef = useRef<HTMLDivElement>(null);
  const hashItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const hashFetchingRef = useRef(false);
  const fileIndexMetaRef = useRef<{ cwd: string; fetchedAt: number } | null>(null);
  const fileIndexFetchingRef = useRef<string | null>(null);
  const lastPathListing = useRef<{ cwd: string; query: string; data: PathListingResponse } | null>(null);
  const draftKeyRef = useRef(draftKey);
  const valueRef = useRef(value);
  const attachedImagesRef = useRef(attachedImages);
  // 附件引用是交接时的唯一同步来源，不能再从一次较早的 React render 反向覆盖。
  const setAttachedImages = useCallback((update: React.SetStateAction<AttachedImage[]>) => {
    const next = typeof update === "function" ? update(attachedImagesRef.current) : update;
    attachedImagesRef.current = next;
    setAttachedImagesState(next);
  }, []);
  const textAttachmentRef = useRef<string | null>(textAttachment);
  const attachedReferencesRef = useRef(attachedReferences);
  const pendingImageCountRef = useRef(0);
  const imageReaderMountedRef = useRef(true);
  useEffect(() => {
    imageReaderMountedRef.current = true;
    return () => { imageReaderMountedRef.current = false; };
  }, []);
  const resizeFrameRef = useRef<number | null>(null);
  const textareaAtMaxHeightRef = useRef(false);
  const queuedSubmitPendingRef = useRef(false);
  valueRef.current = value;
  textAttachmentRef.current = textAttachment;
  attachedReferencesRef.current = attachedReferences;
  const argumentCompletionVisible = !extensionUiOpen && !isComposingRef.current && argumentCompletions.length > 0
    && argumentCompletionSnapshotIsCurrent(argumentCompletionSnapshotRef.current, argumentCompletionSnapshotKey(
      textareaRef.current?.value ?? value,
      textareaRef.current?.selectionStart ?? 0,
      textareaRef.current?.selectionEnd ?? 0,
      draftKey,
    ));

  // A referenced session joins the composer as a chip: its text never enters the
  // textarea, so the draft stays the user's own words and the token is built
  // when the message is sent (lib/session-reference-target.ts).
  const addSessionReference = useCallback((reference: SessionReferenceTarget) => {
    const current = attachedReferencesRef.current;
    const next = canAddSessionReference(current, reference.id) ? [...current, reference] : current;
    if (next !== current) {
      attachedReferencesRef.current = next;
      setAttachedReferences(next);
    }
    setHashQuery(null);
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      autoGrowTextarea(ta);
    });
  }, []);

  // 移回队列、当前提交失败和旧实例的迟到回填都走同一次合并。两次回填可能早于
  // React 更新 textarea，用同步更新的 ref 接住上一份正文和附件。
  const restoreSubmittedInput = useCallback((submitted: OptimisticInputSnapshot<AttachedImage>) => {
    const snapshot = prependSubmittedInput(submitted, {
      value: valueRef.current,
      images: attachedImagesRef.current,
      textAttachment: textAttachmentRef.current,
      references: attachedReferencesRef.current,
      draftKey: draftKeyRef.current ?? null,
    });
    const nextReferences = snapshot.references ?? [];
    valueRef.current = snapshot.value;
    textAttachmentRef.current = snapshot.textAttachment;
    attachedReferencesRef.current = nextReferences;
    setValue(snapshot.value);
    setAttachedImages(snapshot.images);
    setTextAttachment(snapshot.textAttachment);
    setAttachedReferences(nextReferences);
    setAtQuery(null);
    if (snapshot.draftKey) {
      setDraft(snapshot.draftKey, {
        value: snapshot.value,
        images: snapshot.images.map(imageToDraftImage),
        textAttachment: snapshot.textAttachment ?? undefined,
        references: nextReferences,
      });
    }
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea || (draftKeyRef.current ?? null) !== snapshot.draftKey || valueRef.current !== snapshot.value) return;
      textarea.focus();
      textarea.setSelectionRange(snapshot.value.length, snapshot.value.length);
      autoGrowTextarea(textarea);
      scrollTextareaCaretIntoView(textarea);
    });
  }, [setAttachedImages]);

  const prependDraft = useCallback((draft: ChatDraft) => {
    restoreSubmittedInput({
      ...draft,
      // 取回的是原来已接收的附件，不再套用单次上传的数量限制。
      images: draft.images.map(draftImageToAttachedImage),
      textAttachment: draft.textAttachment ?? null,
      draftKey: draftKeyRef.current ?? null,
    });
  }, [restoreSubmittedInput]);

  /** 直接采用草稿存储里的内容（取回结果已经和投递前的输入框内容合并过）。 */
  const adoptStoredDraft = useCallback((key: string) => {
    const stored = getDraft(key);
    const images = draftImagesToAttachedImages(stored?.images);
    const references = stored?.references ?? [];
    valueRef.current = stored?.value ?? "";
    textAttachmentRef.current = stored?.textAttachment ?? null;
    attachedReferencesRef.current = references;
    setValue(stored?.value ?? "");
    setTextAttachment(stored?.textAttachment ?? null);
    setAttachedReferences(references);
    setAttachedImages((previous) => {
      previous.forEach(revokeImagePreview);
      return images;
    });
    setAtQuery(null);
  }, [setAttachedImages]);

  const subscribedDraftKeyRef = useRef<string | null>(null);
  const initialRecallRevisionRef = useRef(draftKey ? recallRevision(draftKey) : 0);
  useEffect(() => {
    if (!draftKey) return;
    const firstMount = subscribedDraftKeyRef.current === null;
    subscribedDraftKeyRef.current = draftKey;
    if (firstMount && recallRevision(draftKey) !== initialRecallRevisionRef.current) {
      // 版本变化只会来自这次挂载尚未收到的投递。直接接管完整草稿，附件和引用也可能单独改变。
      if (getDraft(draftKey)) adoptStoredDraft(draftKey);
    }
    return subscribeRecalledDraft(draftKey, (draft) => {
      if (draftKeyRef.current !== draftKey) return;
      prependDraft(draft);
    });
  }, [adoptStoredDraft, draftKey, prependDraft]);

  const resizeTextarea = useCallback((force = false) => {
    const ta = textareaRef.current;
    if (!ta || (!force && textareaAtMaxHeightRef.current)) return;
    if (resizeFrameRef.current !== null) cancelAnimationFrame(resizeFrameRef.current);
    resizeFrameRef.current = requestAnimationFrame(() => {
      resizeFrameRef.current = null;
      const textarea = textareaRef.current;
      if (!textarea) return;
      if (!force && textarea.scrollHeight <= textarea.clientHeight) return;
      autoGrowTextarea(textarea);
      if (document.activeElement === textarea) scrollTextareaCaretIntoView(textarea);
      textareaAtMaxHeightRef.current = !!textarea.value && textarea.scrollHeight > textarea.clientHeight;
    });
  }, []);

  const handlePaletteDraftMaxHeight = useCallback((height: number | null) => {
    setTextareaMaxHeight(height === null ? null : Math.max(compact ? 96 : 24, height));
  }, [compact]);

  useImperativeHandle(ref, () => ({
    addSessionReference,
    setText(text: string) {
      const ta = textareaRef.current;
      if (!ta) {
        valueRef.current = text;
        setValue(text);
        return;
      }
      // Selected whole, the draft goes in one undoable insert; a collapsed caret
      // would delete it character by character.
      ta.setSelectionRange(0, ta.value.length);
      replaceTextareaRange(ta, 0, ta.value.length, text);
      setAtQuery(null);
      setHashQuery(null);
      requestAnimationFrame(() => autoGrowTextarea(ta));
    },
    pasteText(text: string) {
      // An empty paste inserts nothing, as in the TUI; over a selection it would delete it.
      if (!text) return;
      const ta = textareaRef.current;
      if (!ta) {
        setValue((v) => v + text);
        return;
      }
      replaceTextareaRange(ta, ta.selectionStart ?? ta.value.length, ta.selectionEnd ?? ta.value.length, text);
      setAtQuery(null);
      setHashQuery(null);
      requestAnimationFrame(() => autoGrowTextarea(ta));
    },
    insertIfEmpty(text: string) {
      const ta = textareaRef.current;
      const current = ta ? ta.value : value;
      if (current.trim()) return;
      setValue(text);
      setAtQuery(null);
      setHashQuery(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        ta.focus();
        autoGrowTextarea(ta);
        scrollTextareaCaretIntoView(ta);
      });
    },
    prependDraft,
    prependText(text: string) {
      if (!text.trim()) return;
      const ta = textareaRef.current;
      const current = ta ? ta.value : value;
      // Mirrors the TUI's queue restore: queued text first, then whatever
      // the user already typed, separated by a blank line.
      const combined = [text, current].filter((t) => t.trim()).join("\n\n");
      setValue(combined);
      setAtQuery(null);
      setHashQuery(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        ta.focus();
        ta.setSelectionRange(combined.length, combined.length);
        autoGrowTextarea(ta);
        scrollTextareaCaretIntoView(ta);
      });
    },
    rekeyDraft(previousKey: string, nextKey: string) {
      if (previousKey === nextKey) return;
      if (draftKeyRef.current !== previousKey) {
        rekeyStoredDraft(previousKey, nextKey);
        return;
      }
      const currentDraft = {
        value: valueRef.current,
        images: attachedImagesRef.current.map(imageToDraftImage),
        textAttachment: textAttachmentRef.current ?? undefined,
        references: attachedReferencesRef.current,
      };
      const moved = rekeyStoredDraft(previousKey, nextKey, currentDraft) ?? { value: "", images: [] };
      draftKeyRef.current = nextKey;
      const movedImages = draftImagesToAttachedImages(moved.images);
      attachedReferencesRef.current = moved.references ?? [];
      setAttachedReferences(attachedReferencesRef.current);
      textAttachmentRef.current = moved.textAttachment ?? null;
      setTextAttachment(textAttachmentRef.current);
      valueRef.current = moved.value;
      setValue(moved.value);
      setAttachedImages((current) => {
        current.forEach(revokeImagePreview);
        return movedImages;
      });
      setAtQuery(null);
      setHashQuery(null);
      setHistoryMenuOpen(false);
    },
    focus() {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    },
    insertText(text: string) {
      const ta = textareaRef.current;
      if (!ta) {
        setValue((v) => v + (v ? " " : "") + text);
        return;
      }
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? ta.value.length;
      const before = ta.value.slice(0, start);
      const sep = before.length > 0 && !before.endsWith(" ") ? " " : "";
      replaceTextareaRange(ta, start, end, sep + text);
      setAtQuery(null);
      setHashQuery(null);
    },
    addImages(files: File[]) {
      processImageFiles(files);
    },
    replaceMessage(message: UserMessage) {
      // 编辑历史消息时替换文字与附件，并同步草稿及 DOM，防止旧输入回写。
      clearInput();
      const draft = createDraftFromUserMessage(message);
      const images = draft.images.map(draftImageToAttachedImage);
      valueRef.current = draft.value;
      textAttachmentRef.current = draft.textAttachment ?? null;
      setValue(draft.value);
      setAttachedImages(images);
      setTextAttachment(draft.textAttachment ?? null);
      if (draftKeyRef.current) setDraft(draftKeyRef.current, draft);
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (!ta) return;
        ta.value = draft.value;
        ta.focus();
        ta.setSelectionRange(draft.value.length, draft.value.length);
        autoGrowTextarea(ta);
      });
    },
    insertQuote(text: string) {
      const ta = textareaRef.current;
      if (!ta) {
        setValue((v) => v + quoteSeparator(v) + text);
        return;
      }
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? ta.value.length;
      replaceTextareaRange(ta, start, end, quoteSeparator(ta.value.slice(0, start)) + text);
      setAtQuery(null);
      setHashQuery(null);
    },
    prepareDraftKeyChange(sourceKey: string) {
      if (draftKeyRef.current !== sourceKey) return;
      setDraft(sourceKey, {
        value: textareaRef.current?.value ?? valueRef.current,
        images: attachedImagesRef.current.map(imageToDraftImage),
        textAttachment: textAttachmentRef.current ?? undefined,
        references: attachedReferencesRef.current,
      });
      // 旧 render 的写回 effect 和 key-change effect 都不再拥有这个键。
      draftKeyRef.current = undefined;
    },
    clearAcceptedPrompt() {
      clearInput();
    },
  }));

  const processImageFiles = useCallback(async (files: File[], options?: { clipboardFallback?: boolean }) => {
    if (compact) return;
    const sourceDraftKey = draftKeyRef.current;
    const remaining = Math.max(
      0,
      MAX_ATTACHED_IMAGES - attachedImagesRef.current.length - pendingImageCountRef.current,
    );
    const imageFiles = files.filter((file) => file.type.startsWith("image/"));
    const oversizedImage = imageFiles.find((file) => file.size > MAX_ATTACHED_IMAGE_BYTES);
    if (oversizedImage) {
      setImageAttachmentError(t("chat.imageAttachmentTooLarge", {
        size: (oversizedImage.size / (1024 * 1024)).toFixed(1),
        max: MAX_ATTACHED_IMAGE_BYTES / (1024 * 1024),
      }));
    } else if (imageFiles.length > remaining) {
      setImageAttachmentError(t("chat.imageAttachmentLimit", { max: MAX_ATTACHED_IMAGES }));
    } else {
      setImageAttachmentError(null);
    }
    const acceptedImageFiles = imageFiles
      .filter((file) => file.size <= MAX_ATTACHED_IMAGE_BYTES)
      .slice(0, remaining);
    if (!acceptedImageFiles.length) return;
    pendingImageCountRef.current += acceptedImageFiles.length;
    try {
      const readImages = (imagesToRead: File[]) => Promise.all(
        imagesToRead.map(
          (file) =>
            new Promise<AttachedImage>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => {
                const result = reader.result as string;
                // result is "data:<mime>;base64,<data>"
                const base64 = result.split(",")[1];
                resolve({ data: base64, mimeType: file.type, previewUrl: URL.createObjectURL(file) });
              };
              reader.onerror = reject;
              reader.readAsDataURL(file);
            })
        )
      );
      let newImages: AttachedImage[];
      try {
        newImages = await readImages(acceptedImageFiles);
      } catch (error) {
        if (!options?.clipboardFallback) throw error;
        // 粘贴得到的 File 可能指向其他应用的受保护文件，改取剪贴板里的图片数据。
        let clipboardFiles = await readClipboardImageFiles();
        // 浏览器也读不到时（如微信只放沙盒文件 URL 与 TIFF），请本机服务读取系统剪贴板。
        if (!clipboardFiles.length) clipboardFiles = await readServerClipboardImageFiles();
        const usableFiles = clipboardFiles.filter((file) => file.size <= MAX_ATTACHED_IMAGE_BYTES);
        if (!usableFiles.length) {
          const oversizedFile = clipboardFiles[0];
          if (!oversizedFile) throw error;
          setImageAttachmentError(t("chat.imageAttachmentTooLarge", {
            size: (oversizedFile.size / (1024 * 1024)).toFixed(1),
            max: MAX_ATTACHED_IMAGE_BYTES / (1024 * 1024),
          }));
          return;
        }
        newImages = await readImages(usableFiles.slice(0, acceptedImageFiles.length));
      }
      if (!imageReaderMountedRef.current || draftKeyRef.current !== sourceDraftKey) {
        // 文件读取归属于开始时的草稿；首发交接/导航之后不能把迟到图片加进新输入框。
        if (sourceDraftKey) {
          const draft = getDraft(sourceDraftKey) ?? { value: "", images: [] };
          const images = newImages.slice(0, Math.max(0, MAX_ATTACHED_IMAGES - draft.images.length)).map(imageToDraftImage);
          if (images.length) {
            setDraft(sourceDraftKey, { ...draft, images: [...draft.images, ...images] });
            notifyRecalledDraft(sourceDraftKey, { value: "", images });
          }
        }
        newImages.forEach(revokeImagePreview);
        return;
      }
      const previous = attachedImagesRef.current;
      const accepted = newImages.slice(0, Math.max(0, MAX_ATTACHED_IMAGES - previous.length));
      newImages.slice(accepted.length).forEach(revokeImagePreview);
      const next = [...previous, ...accepted];
      // 交接可能早于 React 提交：先让 prepareDraftKeyChange 能同步读到已完成的图片。
      setAttachedImages(next);
    } catch (error) {
      console.error("读取图片附件失败", error);
      if (imageReaderMountedRef.current && draftKeyRef.current === sourceDraftKey) setImageAttachmentError(t("chat.imageAttachmentReadFailed"));
    } finally {
      pendingImageCountRef.current -= acceptedImageFiles.length;
    }
  }, [compact, setAttachedImages, t]);

  const handleFilePick = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    // 清空 value，下次仍可选择同一文件。
    e.target.value = "";
    // 交给 ChatWindow 时与拖入聊天的文件同一路径：图片附加到消息，其他文件上传到工作目录并 @ 提及。
    if (onAttachFiles) onAttachFiles(files);
    else void processImageFiles(files);
  }, [onAttachFiles, processImageFiles]);

  const removeImage = useCallback((index: number) => {
    setAttachedImages((prev) => {
      const next = [...prev];
      const [removed] = next.splice(index, 1);
      if (removed) revokeImagePreview(removed);
      return next;
    });
  }, [setAttachedImages]);

  const removeSessionReference = useCallback((id: string) => {
    setAttachedReferences((prev) => {
      const next = prev.filter((reference) => reference.id !== id);
      attachedReferencesRef.current = next;
      return next;
    });
  }, []);

  // A chip's tooltip: the project folder and when the session last changed,
  // the two facts a title alone does not tell.
  const referenceTooltip = useCallback((reference: SessionReferenceTarget) => {
    const project = reference.cwd ? reference.cwd.split(/[\\/]/).pop() ?? "" : "";
    const updated = reference.modified
      ? formatShortRelativeTime(reference.modified, locale, new Date())
      : "";
    return [project, updated].filter(Boolean).join(" · ") || referenceTitle(reference);
  }, [locale]);

  const clearImages = useCallback((revoke = true) => {
    setAttachedImages((prev) => {
      if (revoke) prev.forEach(revokeImagePreview);
      return [];
    });
  }, [setAttachedImages]);

  const clearInput = useCallback((revokeImages = true) => {
    argumentCompletionRequestRef.current += 1;
    argumentCompletionAbortRef.current?.abort();
    argumentCompletionAbortRef.current = null;
    argumentCompletionRequestSnapshotRef.current = null;
    argumentCompletionSnapshotRef.current = null;
    argumentCompletionSuppressedRef.current = null;
    setArgumentCompletions([]);
    valueRef.current = "";
    setValue("");
    setAtQuery(null);
    setHashQuery(null);
    setHistoryMenuOpen(false);
    setTextPreviewOpen(false);
    setImageAttachmentError(null);
    if (draftKey) clearDraft(draftKey);
    if (draftKeyRef.current && draftKeyRef.current !== draftKey) clearDraft(draftKeyRef.current);
    textAttachmentRef.current = null;
    setTextAttachment(null);
    clearImages(revokeImages);
    attachedReferencesRef.current = [];
    setAttachedReferences([]);
    if (textareaRef.current) {
      // 发送成功后立即同步 DOM，避免异步会话切换期间旧草稿短暂回写到输入框。
      textareaRef.current.value = "";
      textareaRef.current.setSelectionRange(0, 0);
      textareaRef.current.style.height = "auto";
      textareaAtMaxHeightRef.current = false;
    }
  }, [clearImages, draftKey]);

  async function saveCurrentToStash(save: (draft: StashedContent) => Promise<unknown>) {
    const key = draftKeyRef.current;
    const value = textareaRef.current?.value ?? valueRef.current;
    const images = attachedImagesRef.current;
    const attachment = textAttachmentRef.current;
    if (!value.trim() && !images.length && !attachment) throw new Error(t("stash.emptyDraft"));
    const text = attachment ? [value, `<attached_text filename="pasted-text.txt">\n${attachment}\n</attached_text>`].filter(Boolean).join("\n\n") : value;
    await save({ text, images: images.map(imageToDraftImage) });
    // 等待存盘时，切换会话或继续打字的用户仍保留他们新的草稿。
    if (draftKeyRef.current === key && textareaRef.current?.value === value && attachedImagesRef.current === images
      && textAttachmentRef.current === attachment && pendingImageCountRef.current === 0) clearInput();
  }

  async function sendFromStash(draft: StashedContent, mode: "send" | "steer" | "followUp") {
    const images = draft.images.map(draftImageToAttachedImage);
    onAudioUnlock?.();
    if (mode === "send") return await onSend(draft.text, images, true) === true;
    return await onQueuedSubmit?.(draft.text, mode, images, true) ?? false;
  }

  const canRestoreSubmittedInput = useCallback((snapshot: OptimisticInputSnapshot<AttachedImage>) => (
    imageReaderMountedRef.current && (draftKeyRef.current ?? null) === snapshot.draftKey
  ), []);


  const releaseSubmittedImages = useCallback((images: AttachedImage[]) => {
    images.forEach(revokeImagePreview);
  }, []);

  const handleSubmissionError = useCallback((error: unknown) => {
    console.error("发送消息失败", error);
  }, []);

  const discardSubmittedInput = useCallback((snapshot: OptimisticInputSnapshot<AttachedImage>) => {
    // 这里只会收到卸载/切键后的迟到失败：写回原会话并通知当前挂载的输入框。
    if (snapshot.draftKey) {
      restoreLateDraftSubmission(snapshot.draftKey, {
        value: snapshot.value,
        images: snapshot.images.map(imageToDraftImage),
        textAttachment: snapshot.textAttachment ?? undefined,
        references: snapshot.references,
      });
    }
    releaseSubmittedImages(snapshot.images);
  }, [releaseSubmittedImages]);

  const submitOptimistically = useOptimisticInputSubmission({
    clearInput,
    canRestore: canRestoreSubmittedInput,
    restore: restoreSubmittedInput,
    discard: discardSubmittedInput,
    releaseImages: releaseSubmittedImages,
    onError: handleSubmissionError,
  });
  useEffect(() => {
    // 发送清空或切换草稿 key 时，跳过已排队的旧 render effect，避免旧输入回写。
    // 附件也按同一份判据：补收刚采用存储内容时，这一帧的渲染值还是旧的，不能拿它覆盖回去。
    if (!draftKey || draftKeyRef.current !== draftKey || valueRef.current !== value
      || attachedImagesRef.current !== attachedImages) return;
    setDraft(draftKey, {
      value,
      images: attachedImages.map(imageToDraftImage),
      textAttachment: textAttachment ?? undefined,
      references: attachedReferences,
    });
  }, [attachedImages, attachedReferences, draftKey, textAttachment, value]);

  useEffect(() => {
    const previousDraftKey = draftKeyRef.current;
    if (previousDraftKey === draftKey) return;

    if (previousDraftKey) {
      setDraft(previousDraftKey, {
        value: valueRef.current,
        images: attachedImagesRef.current.map(imageToDraftImage),
        textAttachment: textAttachmentRef.current ?? undefined,
        references: attachedReferencesRef.current,
      });
    }
    const draft = draftKey ? getDraft(draftKey) : null;
    draftKeyRef.current = draftKey;
    argumentCompletionRequestRef.current += 1;
    argumentCompletionAbortRef.current?.abort();
    argumentCompletionAbortRef.current = null;
    argumentCompletionRequestSnapshotRef.current = null;
    argumentCompletionSnapshotRef.current = null;
    argumentCompletionSuppressedRef.current = null;
    setArgumentCompletions([]);
    const nextValue = draft?.value ?? "";
    const nextReferences = draft?.references ?? [];
    valueRef.current = nextValue;
    attachedReferencesRef.current = nextReferences;
    setValue(nextValue);
    setTextAttachment(draft?.textAttachment ?? null);
    setAttachedReferences(nextReferences);
    setImageAttachmentError(null);
    setAtQuery(null);
    setHashQuery(null);
    setHistoryMenuOpen(false);
    setAttachedImages((prev) => {
      prev.forEach(revokeImagePreview);
      return draftImagesToAttachedImages(draft?.images);
    });
  }, [draftKey, setAttachedImages]);

  // 字体族或字重变化会改变行高，需要强制重新测量输入框高度。
  useEffect(() => {
    resizeTextarea(true);
  }, [fontSize, uiFontFamily, uiWeight, resizeTextarea]);

  useEffect(() => {
    resizeTextarea(true);
  }, [draftKey, fontSize, resizeTextarea, value, width, textareaMaxHeight]);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    let measuredWidth = textarea.getBoundingClientRect().width;
    // 侧栏、文件面板和窗口缩放都会改变实际宽度，聊天宽度偏好本身不一定变化；
    // 视口变矮导致上限收紧时，原本无滚动条的长草稿会突然被裁切，也要重新测量。
    const observer = new ResizeObserver(() => {
      const nextWidth = textarea.getBoundingClientRect().width;
      const clipped = Boolean(textarea.value) && textarea.style.overflowY === "hidden" && textarea.scrollHeight > textarea.clientHeight;
      if (nextWidth === measuredWidth && !clipped) return;
      measuredWidth = nextWidth;
      resizeTextarea(true);
    });
    observer.observe(textarea);
    // 高度上限随视口变化，窗口变高时被截断的草稿要能重新长高。
    const handleViewportResize = () => resizeTextarea(true);
    window.addEventListener("resize", handleViewportResize);
    window.visualViewport?.addEventListener("resize", handleViewportResize);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", handleViewportResize);
      window.visualViewport?.removeEventListener("resize", handleViewportResize);
    };
  }, [resizeTextarea]);

  // 页面加载后把光标放进主输入框一次（#1978）：从侧栏稍后打开的会话不抢焦点，
  // 右侧面板与引用弹层不算主输入框；触屏不主动弹键盘；用户已把焦点移到别处时也不抢。
  useEffect(() => {
    const textarea = textareaRef.current;
    if (compact || composerFocusedOnPageLoad || !textarea) return;
    if (textarea.closest("#file-panel, .right-panel-container")) return;
    composerFocusedOnPageLoad = true;
    if (isMobile || window.matchMedia?.("(pointer: coarse)").matches || window.matchMedia?.("(max-width: 640px)").matches) return;
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active && active !== document.body) return;
      textareaRef.current?.focus();
    });
  });

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    // Shift+Enter on desktop, Enter on mobile keyboards: every newline the
    // textarea inserts arrives here, while IME confirmations and sends do not.
    // The new item and the numbers it shifts further down are one undoable edit.
    const continueList = (event: InputEvent) => {
      if (event.inputType !== "insertLineBreak" || !event.cancelable || event.defaultPrevented) return;
      if (event.isComposing || isComposingRef.current) return;
      const { selectionStart, selectionEnd } = ta;
      const edit = getMarkdownListContinuation(ta.value, selectionStart, selectionEnd);
      if (!edit) return;
      ta.setSelectionRange(edit.start, edit.end);
      if (!document.execCommand(edit.text ? "insertText" : "delete", false, edit.text)) {
        ta.setSelectionRange(selectionStart, selectionEnd);
        return; // The browser can still perform the original edit.
      }
      event.preventDefault();
      ta.setSelectionRange(edit.caret, edit.caret);
    };
    ta.addEventListener("beforeinput", continueList);
    return () => ta.removeEventListener("beforeinput", continueList);
  }, []);

  useEffect(() => {
    return () => {
      if (resizeFrameRef.current !== null) cancelAnimationFrame(resizeFrameRef.current);
      attachedImagesRef.current.forEach(revokeImagePreview);
    };
  }, []);

  const [builtinCommandPending, setBuiltinCommandPending] = useState(false);
  const builtinCommandPendingRef = useRef(false);
  const builtinCommandFocusRef = useRef<HTMLTextAreaElement | null>(null);

  useLayoutEffect(() => {
    if (builtinCommandPending) {
      const cancelRestore = (event: PointerEvent) => {
        if (event.target !== builtinCommandFocusRef.current) builtinCommandFocusRef.current = null;
      };
      document.addEventListener("pointerdown", cancelRestore, true);
      return () => document.removeEventListener("pointerdown", cancelRestore, true);
    }
    const textarea = builtinCommandFocusRef.current;
    builtinCommandFocusRef.current = null;
    // Disabling the fieldset blurs its editor. Wait for the enabling commit,
    // and leave focus alone if the command or the user moved it elsewhere.
    if (textarea?.isConnected && document.activeElement === document.body
      && !document.querySelector('[aria-modal="true"]')) {
      textarea.focus({ preventScroll: true });
    }
  }, [builtinCommandPending]);
  const runBuiltinCommand = useCallback(async (msg: string): Promise<boolean> => {
    if (!msg.startsWith("/") || attachedImages.length || textAttachment || !onBuiltinCommand) return false;
    if (builtinCommandPendingRef.current) return true;
    builtinCommandFocusRef.current = document.activeElement === textareaRef.current ? textareaRef.current : null;
    builtinCommandPendingRef.current = true;
    setBuiltinCommandPending(true);
    // The command stays in the composer while it runs, but it was already
    // issued: a reload meanwhile must not bring it back to be run again.
    const releaseStoredDraft = draftKeyRef.current ? holdStoredDraft(draftKeyRef.current) : null;
    try {
      const result = await onBuiltinCommand(msg);
      // 命令等待期间外部路径可能恢复草稿，只清理仍与提交内容一致的输入。
      if (result.handled && !result.error && canClearBuiltinCommandInput(valueRef.current, attachedImagesRef.current.length, msg)) clearInput();
      return result.handled;
    } finally {
      releaseStoredDraft?.();
      builtinCommandPendingRef.current = false;
      setBuiltinCommandPending(false);
    }
  }, [attachedImages.length, textAttachment, onBuiltinCommand, clearInput]);

  const handleSend = useCallback(async () => {
    const msg = value.trim();
    const references = attachedReferencesRef.current;
    if (!msg && !attachedImages.length && !textAttachment && !references.length) return;
    // 初始化未完成时服务端会让 prompt 排队等待，这里保持输入、明确等待而不是静默无响应。
    if (extensionsInitializing) return;
    onAudioUnlock?.();
    const builtinAllowed = !isStreaming || offersBuiltinSlashCommandWhileStreaming(msg);
    if (builtinAllowed && !textAttachment && await runBuiltinCommand(msg)) return;
    if (isStreaming && !(msg.startsWith("!") && !textAttachment && !attachedImages.length)) return;
    const messageWithTextAttachment = textAttachment
      ? [msg, `<attached_text filename="pasted-text.txt">\n${textAttachment}\n</attached_text>`].filter(Boolean).join("\n\n")
      : msg;
    const finalMessage = withSessionReferences(messageWithTextAttachment, references);
    const submittedReferences = [...references];
    const submittedImages = [...attachedImages];
    await submitOptimistically(
      { value, images: submittedImages, textAttachment, references: submittedReferences, draftKey: draftKeyRef.current ?? null },
      () => onSend(finalMessage, submittedImages.length ? submittedImages : undefined),
    );
  }, [value, textAttachment, attachedImages, isStreaming, extensionsInitializing, runBuiltinCommand, onSend, onAudioUnlock, submitOptimistically]);

  // 有内容才可发送；扩展绑定未完成时按钮保持不可用并显示等待状态。
  const sendButtonDisabled = extensionsInitializing
    || (!value.trim() && !attachedImages.length && !textAttachment && !attachedReferences.length);
  const slashInputEnd = Math.min(slashCursor ?? value.length, value.length);
  const slashInputPrefix = value.slice(0, slashInputEnd);
  // @ token 中的 / 属于路径；让 slashQuery 保持 null，避免计算候选并触发命令加载。
  const slash = compact || atQuery !== null ? null : findSlashQuery(slashInputPrefix);
  const slashQuery = slash?.query ?? null;

  const filteredSlashCommands = useMemo(() => {
    if (slashQuery === null) return [];
    const commands = [...BUILTIN_SLASH_COMMANDS.filter((command) => !isStreaming || command.availableWhileStreaming), ...(slashCommands ?? [])]
      .filter((command) => !slash?.inline || command.source === "skill");
    return filterSlashCommands(commands, slashQuery, t);
  }, [isStreaming, slash?.inline, slashCommands, slashQuery, t]);

  const {
    commands: displayedSlashCommands,
    groups: groupedSlashCommands,
  } = useMemo(
    () => buildSlashCommandLayout(filteredSlashCommands, skillDormancy, slashQuery ?? ""),
    [filteredSlashCommands, skillDormancy, slashQuery],
  );

  const slashCommandCountLabel = filteredSlashCommands.length === 1
    ? t(slashQuery ? "chat.match" : "chat.command")
    : t(slashQuery ? "chat.matches" : "chat.commands", { count: filteredSlashCommands.length });
  const hasInputText = Boolean(value.trim());
  const canQueueStreamingMessage = (hasInputText || attachedImages.length > 0 || attachedReferences.length > 0) && !textAttachment && !queuedSubmitPending;
  // 模型能力未知时不阻止发送；仅对明确不支持图片的模型提示。
  // 移动端一行输入框（已有会话）：+ | 文本框 | 发送 同一行，不再上下堆叠。
  const stackedComposer = stacksComposerLayout(compact, isMobile) && !(isMobile && !compact && mobileCollapsibleControls);
  const showImageUnsupportedWarning = (
    attachedImages.length > 0
    && !modelSupportsImageInput(modelState.model, modelState.list)
    && !imageWarningDismissed
  );
  useEffect(() => {
    if (attachedImages.length === 0) setImageWarningDismissed(false);
  }, [attachedImages.length]);

  // ── @ file autocomplete ──────────────────────────────────────────────────
  // Recomputed from the text before the caret on every change/caret move.
  // Disabled entirely when there is no cwd (new session without a directory).
  const updateAtQuery = useCallback((text: string, cursor: number | null) => {
    if (!cwd) {
      setAtQuery(null);
      return;
    }
    const pos = cursor ?? text.length;
    setAtQuery(extractAtQuery(text.slice(0, pos)));
  }, [cwd]);

  const updateHashQuery = useCallback((text: string, cursor: number | null) => {
    const pos = cursor ?? text.length;
    setHashQuery(extractHashQuery(text.slice(0, pos)));
  }, []);

  const atQueryText = atQuery?.query ?? null;
  // 显式路径 token（`../`、`./`、`~/`、绝对路径等）按需列出该目录（/api/file-index/browse），
  // 不拿它过滤项目索引，因为索引里只有 cwd 内的文件。
  const atPathQuery = atQueryText !== null && isOutsideCwdPathQuery(atQueryText) ? atQueryText : null;
  const atLocalMatches: FileIndexEntry[] = React.useMemo(() => (
    atQueryText !== null && atPathQuery === null && fileIndex && fileIndex.cwd === cwd
      ? filterFileEntries(fileIndex.entries, atQueryText)
      : []
  ), [atQueryText, atPathQuery, fileIndex, cwd]);

  // 客户端索引被截断（仓库大于索引上限）时，本地过滤看不到深层文件，所以同时让服务端
  // 针对完整列表排序。本地匹配先渲染，稍防抖后的服务端结果到达后替换；useDebouncedQuery
  // 按 URL 标记回答，旧查询的迟到结果会被忽略。失败的搜索保留本地匹配，下一次按键重试。
  const needsServerSearch = Boolean(atPathQuery === null && atQueryText && fileIndex?.truncated && fileIndex.cwd === cwd);
  const indexSearch = useDebouncedQuery<{ matches?: FileIndexEntry[] }>(
    needsServerSearch && cwd && atQueryText
      ? `/api/file-index?cwd=${encodeURIComponent(cwd)}&q=${encodeURIComponent(atQueryText)}`
      : null,
  );
  const serverResultInUse = indexSearch.data !== null;

  // 和索引搜索一样防抖：每个停顿后的前缀只发一次请求，路径保留用户输入的原样。
  // 下一次请求在途时，若上一次列表属于同一目录，就用已输入的最后一段缩窄它，
  // 这样在目录里继续输入时菜单不会闪空。
  const pathListing = useDebouncedQuery<PathListingResponse>(
    atPathQuery !== null && cwd
      ? `/api/file-index/browse?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(atPathQuery)}`
      : null,
  );
  const pathListingData = pathListing.data;
  useEffect(() => {
    if (pathListingData && atPathQuery !== null && cwd) lastPathListing.current = { cwd, query: atPathQuery, data: pathListingData };
  }, [pathListingData, atPathQuery, cwd]);

  // 菜单和索引一样最多显示 AT_RESULT_LIMIT 行；列表返回的完整匹配数另留给标题。
  const atMatches: FileIndexEntry[] = useMemo(() => {
    if (atPathQuery !== null) {
      // 换会话后另一个 cwd 的 `../` 不是同一个目录：只有当前 cwd 的上一份列表能用来缩窄。
      const last = lastPathListing.current?.cwd === cwd ? lastPathListing.current : null;
      const entries = pathListingData?.entries ?? narrowPathListing(atPathQuery, last);
      return entries.slice(0, AT_RESULT_LIMIT);
    }
    return serverResultInUse && indexSearch.data ? indexSearch.data.matches ?? [] : atLocalMatches;
  }, [atPathQuery, pathListingData, serverResultInUse, indexSearch.data, atLocalMatches, cwd]);
  const atMatchCount = atPathQuery !== null && pathListingData ? pathListingData.entries?.length ?? 0 : atMatches.length;
  // 列表自身的回答已经计入全部匹配，不只是菜单展示的行；只有服务端截断时这个计数才是下限。
  const atMatchCountCapped = atPathQuery !== null && Boolean(pathListingData?.truncated);
  const pathListingLoading = atPathQuery !== null && pathListing.loading && !pathListing.failed && atMatches.length === 0;

  // 渲染和键盘共用唯一菜单；@ 路径收起后也不能把其中的 / 当作斜杠命令重新露出。
  const activeInputPalette = historyMenuOpen ? "history"
    : atQuery !== null ? (atMenuOpen ? "file" : null)
      : slashMenuOpen && slashQuery !== null && (!slashQuery || slashCommandsLoading || displayedSlashCommands.length > 0) ? "slash" : null;

  // Open/reset the menu whenever the @token appears or changes (mirrors the
  // slash menu: Escape closes it, the next keystroke re-opens it).
  const atTokenKey = atQuery === null ? null : `${atQuery.start}:${atQuery.quoted ? 1 : 0}:${atQuery.query}`;
  useEffect(() => {
    if (atTokenKey === null) {
      setAtMenuOpen(false);
      setAtActiveIndex(0);
      return;
    }
    setAtMenuOpen(true);
    setAtActiveIndex(0);
  }, [atTokenKey]);

  // Fetch the file index when the menu opens. The server caches per cwd for
  // ~10s, so re-opening refreshes cheaply; while typing nothing refetches.
  // 只有过滤项目索引的 token 才拉索引；显式路径只读目录列表。
  const atIndexTokenActive = atQuery !== null && atPathQuery === null;
  useEffect(() => {
    if (!atIndexTokenActive || !cwd) return;
    const meta = fileIndexMetaRef.current;
    if (meta && meta.cwd === cwd && Date.now() - meta.fetchedAt < 10_000) return;
    if (fileIndexFetchingRef.current === cwd) return;
    fileIndexFetchingRef.current = cwd;
    const fetchCwd = cwd;
    setFileIndexLoading(true);
    fetch(`/api/file-index?cwd=${encodeURIComponent(fetchCwd)}`)
      .then((res) => {
        if (!res.ok) throw new Error(`file index failed: ${res.status}`);
        return res.json() as Promise<{ files?: string[]; truncated?: boolean }>;
      })
      .then((data) => {
        setFileIndex({ cwd: fetchCwd, entries: buildEntriesFromFiles(data.files ?? []), truncated: !!data.truncated });
        fileIndexMetaRef.current = { cwd: fetchCwd, fetchedAt: Date.now() };
      })
      .catch(() => {
        // Leave any previous index in place; next open retries.
        fileIndexMetaRef.current = null;
      })
      .finally(() => {
        fileIndexFetchingRef.current = null;
        setFileIndexLoading(false);
      });
  }, [atIndexTokenActive, cwd]);

  // ── # session autocomplete ──────────────────────────────────────────────
  // The composer's project root (from the catalogue) ranks that project's
  // sessions first, as OpenCode ranks its @ session search.
  const currentProjectRoot = React.useMemo(() => {
    if (!cwd || !hashSessions) return undefined;
    return hashSessions.find((s) => s.cwd === cwd)?.projectRoot ?? undefined;
  }, [cwd, hashSessions]);

  const hashMatches: SessionInfo[] = React.useMemo(() => (
    hashQuery !== null && hashSessions
      ? filterSessionEntries(hashSessions, hashQuery.query, HASH_RESULT_LIMIT, currentProjectRoot)
      : []
  ), [hashQuery, hashSessions, currentProjectRoot]);

  // An unmatched #token leaves the arrow keys to the textarea. Keep the token
  // active until the session catalogue arrives, including for pasted queries.
  const hashGaveUp = hashQuery !== null && hashSessions !== null && hashMatches.length === 0 && hashQuery.query !== "";
  const hashTokenKey = hashQuery === null || hashGaveUp ? null : `${hashQuery.start}:${hashQuery.query}`;
  useEffect(() => {
    if (hashTokenKey === null) {
      setHashMenuOpen(false);
      setHashActiveIndex(0);
      return;
    }
    setHashMenuOpen(true);
    setHashActiveIndex(0);
  }, [hashTokenKey]);

  // Fetch the session catalogue when the menu opens, once per component
  // instance; the server caches its own scan.
  useEffect(() => {
    if (!hashMenuOpen || hashSessions !== null || hashFetchingRef.current) return;
    hashFetchingRef.current = true;
    setHashLoading(true);
    fetch("/api/sessions")
      .then((res) => {
        if (!res.ok) throw new Error(`sessions fetch failed: ${res.status}`);
        return res.json() as Promise<{ sessions?: SessionInfo[] }>;
      })
      .then((data) => setHashSessions(data.sessions ?? []))
      .catch(() => {
        // Leave the menu empty; the next open retries.
      })
      .finally(() => {
        hashFetchingRef.current = false;
        setHashLoading(false);
      });
  }, [hashMenuOpen, hashSessions]);

  const applyHashCompletion = useCallback((session: SessionInfo) => {
    if (!hashQuery) return;
    const ta = textareaRef.current;
    const caret = ta?.selectionStart ?? value.length;
    // The query leaves the draft by state, not by typing it out: the chip takes
    // its place, and a native edit here raced the controlled value (the text
    // came back on the next render).
    const next = `${value.slice(0, hashQuery.start)}${value.slice(caret)}`;
    valueRef.current = next;
    setValue(next);
    if (ta) {
      ta.value = next;
      ta.setSelectionRange(hashQuery.start, hashQuery.start);
    }
    setHashMenuOpen(false);
    setHashActiveIndex(0);
    addSessionReference({
      id: session.id,
      title: session.name || session.firstMessage || session.id,
      cwd: session.cwd,
      modified: session.modified,
    });
  }, [hashQuery, addSessionReference, value]);

  useEffect(() => {
    if (hashActiveIndex >= hashMatches.length) {
      setHashActiveIndex(Math.max(0, hashMatches.length - 1));
    }
  }, [hashMatches.length, hashActiveIndex]);

  useEffect(() => {
    hashItemRefs.current.length = hashMatches.length;
  }, [hashMatches.length]);

  useEffect(() => {
    if (!hashMenuOpen || extensionUiOpen) return;
    hashItemRefs.current[hashActiveIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [hashActiveIndex, hashMenuOpen, extensionUiOpen]);

  useLayoutEffect(() => {
    if (!hashMenuOpen || hashQuery === null || extensionUiOpen) {
      setHashMenuMaxHeight(null);
      return;
    }
    const menu = hashMenuRef.current;
    if (!menu) return;
    return subscribeUpwardMenuMaxHeight(menu, (nextHeight) => {
      setHashMenuMaxHeight((current) => current === nextHeight ? current : nextHeight);
    });
  }, [hashMenuOpen, hashQuery, extensionUiOpen]);

  const applyAtCompletion = useCallback((entry: FileIndexEntry) => {
    if (!atQuery) return;
    const ta = textareaRef.current;
    if (!ta) return;
    const cursor = ta.selectionStart ?? ta.value.length;
    // Completing inside a quoted token (@"my dir/… with the caret before the
    // closing quote): replace that old quote too, since the insertion has one.
    const replaceEnd = cursor + (atQuery.quoted && ta.value[cursor] === '"' ? 1 : 0);
    const insert = buildAtInsertText(entry.path, entry.isDir, atQuery.quoted);
    const newPos = atQuery.start + insert.cursorOffset;
    replaceTextareaRange(ta, atQuery.start, replaceEnd, insert.text, insert.cursorOffset);
    // The native input event updates the controlled value. Re-derive using the
    // adjusted caret because quoted directories place it before the last quote.
    setAtQuery(extractAtQuery(ta.value.slice(0, newPos)));
  }, [atQuery]);

  useEffect(() => {
    if (atActiveIndex >= atMatches.length) {
      setAtActiveIndex(Math.max(0, atMatches.length - 1));
    }
  }, [atMatches.length, atActiveIndex]);

  useLayoutEffect(() => {
    if (!argumentCompletionVisible || extensionUiOpen) {
      setArgumentCompletionMaxHeight(null);
      return;
    }
    const menu = argumentCompletionMenuRef.current;
    if (!menu) return;
    return subscribeUpwardMenuMaxHeight(menu, (height) => setArgumentCompletionMaxHeight((current) => current === height ? current : height));
  }, [argumentCompletionVisible, extensionUiOpen]);

  useEffect(() => {
    if (argumentCompletionVisible) argumentCompletionItemRefs.current[argumentCompletionIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [argumentCompletionIndex, argumentCompletionVisible]);

  useEffect(() => {
    if (historyActiveIndex >= inputHistory.length) {
      setHistoryActiveIndex(Math.max(0, inputHistory.length - 1));
    }
  }, [inputHistory.length, historyActiveIndex]);


  const invalidateArgumentCompletion = useCallback(() => {
    argumentCompletionRequestRef.current += 1;
    argumentCompletionAbortRef.current?.abort();
    argumentCompletionAbortRef.current = null;
    argumentCompletionRequestSnapshotRef.current = null;
    argumentCompletionSnapshotRef.current = null;
    setArgumentCompletions([]);
    setArgumentCaretRevision((revision) => revision + 1);
  }, []);

  useEffect(() => {
    const textarea = textareaRef.current;
    // 每次按键后都会跑这个 effect。只有在确实有内容时才清空：每次新建 [] 会排入一个
    // 普通优先级渲染，快速按键不给它执行机会，累积约 50 次提交后 React 从下一次 onChange
    // 抛出 "Maximum update depth exceeded"，那一次按键的字符就丢了（#2039）。
    if (argumentCompletionsRef.current.length > 0) setArgumentCompletions([]);
    argumentCompletionSnapshotRef.current = null;
    argumentCompletionAbortRef.current?.abort();
    argumentCompletionAbortRef.current = null;
    argumentCompletionRequestSnapshotRef.current = null;
    if (!onGetArgumentCompletions || !draftKey || extensionUiOpen || isComposingRef.current || !textarea) return;
    const snapshot = argumentCompletionSnapshotKey(value, textarea.selectionStart, textarea.selectionEnd, draftKey);
    if (argumentCompletionIsSuppressed(snapshot, argumentCompletionSuppressedRef.current) || textarea.selectionStart !== textarea.selectionEnd) return;
    const target = getArgumentCompletionTarget(value, textarea.selectionStart);
    if (!target || !slashCommands?.some((command) => command.name === target.commandName && command.source === "extension")) return;
    const requestId = ++argumentCompletionRequestRef.current;
    const controller = new AbortController();
    argumentCompletionAbortRef.current = controller;
    argumentCompletionRequestSnapshotRef.current = snapshot;
    const timer = window.setTimeout(() => {
      onGetArgumentCompletions(target.commandName, target.prefix, controller.signal).then((items) => {
        const current = textareaRef.current;
        const currentSnapshot = current && argumentCompletionSnapshotKey(current.value, current.selectionStart, current.selectionEnd, draftKeyRef.current);
        const isCurrentRequest = ownsArgumentCompletionRequest(
          requestId,
          argumentCompletionRequestRef.current,
          controller,
          argumentCompletionAbortRef.current,
        );
        if (isCurrentRequest) {
          argumentCompletionRequestSnapshotRef.current = null;
          argumentCompletionAbortRef.current = null;
        }
        if (!isCurrentRequest || controller.signal.aborted || isComposingRef.current || currentSnapshot !== snapshot) return;
        argumentCompletionSnapshotRef.current = snapshot;
        setArgumentCompletions(items ?? []);
        setArgumentCompletionIndex(0);
      }).catch(() => {
        const isCurrentRequest = ownsArgumentCompletionRequest(
          requestId,
          argumentCompletionRequestRef.current,
          controller,
          argumentCompletionAbortRef.current,
        );
        if (isCurrentRequest) {
          argumentCompletionRequestSnapshotRef.current = null;
          argumentCompletionAbortRef.current = null;
        }
        if (isCurrentRequest && !controller.signal.aborted) setArgumentCompletions([]);
      });
    }, 100);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      if (argumentCompletionAbortRef.current === controller) {
        argumentCompletionAbortRef.current = null;
        argumentCompletionRequestSnapshotRef.current = null;
      }
    };
  }, [value, draftKey, slashCommands, onGetArgumentCompletions, extensionUiOpen, argumentCaretRevision]);

  const applyArgumentCompletion = useCallback((item: { value: string; label: string; description?: string }) => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const caret = textarea.selectionStart;
    const snapshot = argumentCompletionSnapshotKey(textarea.value, caret, textarea.selectionEnd, draftKeyRef.current);
    if (argumentCompletionSnapshotRef.current !== snapshot || caret !== textarea.selectionEnd) return;
    const target = getArgumentCompletionTarget(textarea.value, caret);
    if (!target) return;
    replaceArgumentCompletion(textarea, target, item.value, draftKeyRef.current, (snapshot) => {
      argumentCompletionSuppressedRef.current = snapshot;
    });
    setValue(textarea.value);
    setArgumentCompletions([]);
    requestAnimationFrame(() => {
      textarea.focus();
      autoGrowTextarea(textarea);
    });
  }, []);

  const applyHistoryInput = useCallback((text: string) => {
    setValue(text);
    setHistoryMenuOpen(false);
    setHistoryActiveIndex(0);
    setAtQuery(null);
    setHashQuery(null);
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(text.length, text.length);
      autoGrowTextarea(ta);
      scrollTextareaCaretIntoView(ta);
    });
  }, []);

  const applySlashCommand = useCallback((command: SlashCommandPaletteItem) => {
    const inputEnd = Math.min(slashCursor ?? value.length, value.length);
    const inputPrefix = value.slice(0, inputEnd);
    const activeSlash = findSlashQuery(inputPrefix);
    if (!activeSlash) return;
    const selectedPrefix = applySlashSelection(inputPrefix, activeSlash, command.name);
    const nextValue = selectedPrefix + value.slice(inputEnd);
    const nextCursor = selectedPrefix.length;
    setValue(nextValue);
    setSlashCursor(nextCursor);
    setSlashMenuOpen(false);
    setSlashActiveIndex(0);
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(nextCursor, nextCursor);
      autoGrowTextarea(ta);
    });
  }, [slashCursor, value]);

  const sendToSideChat = useCallback(() => {
    const text = value.trim();
    const references = attachedReferencesRef.current;
    if ((!text && !references.length) || attachedImages.length || !onSideChat) return;
    const message = withSessionReferences(text, references);
    clearInput();
    onSideChat(message);
  }, [value, attachedImages, onSideChat, clearInput]);

  const sendQueued = useCallback(async (mode: "steer" | "followup") => {
    const text = value.trim();
    const submittedReferences = [...attachedReferencesRef.current];
    const msg = withSessionReferences(text, submittedReferences);
    if (text.startsWith("!") && !attachedImages.length && !textAttachment) {
      await handleSend();
      return;
    }
    const submittedImages = [...attachedImages];
    if ((!msg && submittedImages.length === 0) || textAttachment || !onQueuedSubmit || queuedSubmitPendingRef.current) return;
    queuedSubmitPendingRef.current = true;
    setQueuedSubmitPending(true);
    onAudioUnlock?.();
    try {
      if (!submittedImages.length && offersBuiltinSlashCommandWhileStreaming(msg) && await runBuiltinCommand(msg)) return;
      // 发送即清空：服务端已受理的排队消息不该再占着输入框（命令可能跑很久才回执）。
      // 只有明确未受理或请求失败才把文字和附件放回，见 submitOptimistically。
      await submitOptimistically(
        { value, images: submittedImages, textAttachment, references: submittedReferences, draftKey: draftKeyRef.current ?? null },
        () => onQueuedSubmit(
          msg,
          mode === "steer" ? "steer" : "followUp",
          submittedImages.length ? submittedImages : undefined,
        ),
      );
    } finally {
      queuedSubmitPendingRef.current = false;
      setQueuedSubmitPending(false);
    }
  }, [value, attachedImages, textAttachment, onQueuedSubmit, onAudioUnlock, runBuiltinCommand, handleSend, submitOptimistically]);

  const getNextSlashIndex = useCallback((direction: "up" | "down" | "left" | "right") => {
    const lastIndex = displayedSlashCommands.length - 1;
    if (lastIndex < 0) return 0;

    if (direction === "left") return Math.max(0, slashActiveIndex - 1);
    if (direction === "right") return Math.min(lastIndex, slashActiveIndex + 1);

    const currentNode = slashItemRefs.current[slashActiveIndex];
    if (!currentNode) {
      return direction === "down"
        ? Math.min(lastIndex, slashActiveIndex + 1)
        : Math.max(0, slashActiveIndex - 1);
    }

    const currentRect = currentNode.getBoundingClientRect();
    const currentX = currentRect.left + currentRect.width / 2;
    const currentY = currentRect.top + currentRect.height / 2;
    let bestIndex = -1;
    let bestScore = Number.POSITIVE_INFINITY;

    for (let index = 0; index <= lastIndex; index += 1) {
      if (index === slashActiveIndex) continue;
      const node = slashItemRefs.current[index];
      if (!node) continue;
      const rect = node.getBoundingClientRect();
      const candidateY = rect.top + rect.height / 2;
      const verticalDelta = candidateY - currentY;
      if (direction === "down" ? verticalDelta <= 4 : verticalDelta >= -4) continue;

      const candidateX = rect.left + rect.width / 2;
      const score = Math.abs(verticalDelta) * 1000 + Math.abs(candidateX - currentX);
      if (score < bestScore) {
        bestIndex = index;
        bestScore = score;
      }
    }

    if (bestIndex >= 0) return bestIndex;
    return direction === "down"
      ? Math.min(lastIndex, slashActiveIndex + 1)
      : Math.max(0, slashActiveIndex - 1);
  }, [displayedSlashCommands.length, slashActiveIndex]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      const nativeEvent = e.nativeEvent;
      const enterKey = e.key === "Enter" && !e.shiftKey;
      // 手机没有单独设置时默认 Ctrl/Cmd+Enter（useEnterSendMode 返回生效值），
      // 只有明确选了 Enter 才用普通 Enter 发送（#2016）。
      const sendShortcut = enterSendMode === "ctrlEnter"
        ? enterKey && (e.ctrlKey || e.metaKey)
        : enterKey;
      // 桌面键盘的菜单与 IME 守卫接受普通 Enter；手机键盘的 Enter 默认换行，
      // 菜单也只认发送快捷键（选了 Enter 发送时快捷键就是普通 Enter）。
      const acceptShortcut = isMobile ? sendShortcut : enterKey;
      const recentlyComposed = Date.now() - lastCompositionEndAtRef.current < COMPOSITION_END_ENTER_GRACE_MS;
      const isComposing =
        isComposingRef.current ||
        nativeEvent.isComposing ||
        nativeEvent.keyCode === 229;

      if (acceptShortcut && (isComposing || recentlyComposed)) {
        if (recentlyComposed) e.preventDefault();
        return;
      }

      if (e.key === "Escape" && !isComposing && !extensionUiOpen) {
        const textarea = textareaRef.current;
        const target = textarea && getArgumentCompletionTarget(textarea.value, textarea.selectionStart);
        const snapshot = textarea && argumentCompletionSnapshotKey(textarea.value, textarea.selectionStart, textarea.selectionEnd, draftKeyRef.current);
        const commandHasCompleter = target && onGetArgumentCompletions
          && slashCommands?.some((command) => command.name === target.commandName && command.source === "extension");
        const visibleResults = Boolean(snapshot && argumentCompletionSnapshotRef.current === snapshot && argumentCompletions.length > 0);
        const ownsArgumentCompletion = argumentCompletionOwnsEscape({
          visibleResults,
          pendingRequest: Boolean(commandHasCompleter && argumentCompletionRequestSnapshotRef.current === snapshot && argumentCompletionAbortRef.current),
          snapshot,
          suppressedSnapshot: argumentCompletionSuppressedRef.current,
        });
        if (ownsArgumentCompletion) {
          e.preventDefault();
          if (snapshot) argumentCompletionSuppressedRef.current = snapshot;
          invalidateArgumentCompletion();
          return;
        }
      }

      const textarea = textareaRef.current;
      const currentArgumentSnapshot = textarea && argumentCompletionSnapshotKey(textarea.value, textarea.selectionStart, textarea.selectionEnd, draftKeyRef.current);
      const hasCurrentArgumentResults = Boolean(currentArgumentSnapshot
        && argumentCompletionSnapshotRef.current === currentArgumentSnapshot
        && argumentCompletions.length > 0);
      if (hasCurrentArgumentResults && !extensionUiOpen && !isComposing) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const delta = e.key === "ArrowDown" ? 1 : -1;
          setArgumentCompletionIndex((index) => (index + delta + argumentCompletions.length) % argumentCompletions.length);
          return;
        }
        if ((e.key === "Tab" || acceptShortcut) && argumentCompletions[argumentCompletionIndex]) {
          e.preventDefault();
          applyArgumentCompletion(argumentCompletions[argumentCompletionIndex]);
          return;
        }
      }

      if (activeInputPalette === "history" && !extensionUiOpen && !isComposing) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setHistoryActiveIndex((i) => Math.min(Math.max(0, inputHistory.length - 1), i + 1));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setHistoryActiveIndex((i) => Math.max(0, i - 1));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setHistoryMenuOpen(false);
          return;
        }
        if ((e.key === "Tab" || acceptShortcut) && inputHistory[historyActiveIndex]) {
          e.preventDefault();
          applyHistoryInput(inputHistory[historyActiveIndex]);
          return;
        }
      }

      if (activeInputPalette === "slash" && !extensionUiOpen && !isComposing) {
        if (e.key.startsWith("Arrow") && !displayedSlashCommands.length) return;
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("down"));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("up"));
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("right"));
          return;
        }
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("left"));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setSlashMenuOpen(false);
          return;
        }
        const selectedCommand = displayedSlashCommands[slashActiveIndex];
        if (e.key === "Tab" && selectedCommand) {
          e.preventDefault();
          applySlashCommand(selectedCommand);
          return;
        }
        if (acceptShortcut && selectedCommand) {
          e.preventDefault();
          if (sendShortcut && submitsSlashCommandOnEnter(value, selectedCommand, isStreaming)) {
            setSlashMenuOpen(false);
            if (isStreaming) void sendQueued(e.altKey ? "followup" : "steer");
            else void handleSend();
          } else {
            applySlashCommand(selectedCommand);
          }
          return;
        }
      }

      // @ file menu — skip while composing so IME candidate navigation
      // (arrows/Enter/Tab) is never intercepted.
      if (activeInputPalette === "file" && !extensionUiOpen && !isComposing) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setAtActiveIndex((i) => Math.min(Math.max(0, atMatches.length - 1), i + 1));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setAtActiveIndex((i) => Math.max(0, i - 1));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setAtMenuOpen(false);
          return;
        }
        if ((e.key === "Tab" || acceptShortcut) && atMatches[atActiveIndex]) {
          e.preventDefault();
          applyAtCompletion(atMatches[atActiveIndex]);
          return;
        }
      }

      // # session menu — mirrors the @ file menu; skip while composing.
      if (hashMenuOpen && hashQuery !== null && !extensionUiOpen && !isComposing) {
        if (e.key.startsWith("Arrow") && !hashMatches.length) return;
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setHashActiveIndex((i) => cycleListIndex(i, hashMatches.length, 1));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setHashActiveIndex((i) => cycleListIndex(i, hashMatches.length, -1));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setHashMenuOpen(false);
          return;
        }
        if ((e.key === "Tab" || acceptShortcut) && hashMatches[hashActiveIndex]) {
          e.preventDefault();
          void applyHashCompletion(hashMatches[hashActiveIndex]);
          return;
        }
      }

      if (e.key === "ArrowUp" && !isComposing && !isStreaming && inputHistory.length > 0 && value.trim().length === 0) {
        e.preventDefault();
        setSlashMenuOpen(false);
        setAtMenuOpen(false);
        setHashMenuOpen(false);
        setHistoryActiveIndex(inputHistory.length - 1);
        setHistoryMenuOpen(true);
        return;
      }

      if (!isComposing && !extensionUiOpen && !e.ctrlKey && !e.altKey && !e.metaKey) {
        const ta = e.currentTarget;
        if (e.key === "Tab") {
          const edit = getMarkdownListIndentEdit(ta.value, ta.selectionStart, ta.selectionEnd, e.shiftKey ? "outdent" : "indent");
          if (edit) {
            e.preventDefault();
            // Replace the whole block in one undoable edit, including any renumbered siblings.
            ta.setSelectionRange(edit.start, edit.end);
            replaceTextareaRange(ta, edit.start, edit.end, edit.text);
            ta.setSelectionRange(edit.selectionStart, edit.selectionEnd);
            scrollTextareaCaretIntoView(ta);
            return;
          }
        }
        if ((e.key === "PageUp" || e.key === "PageDown") && onScrollTranscript && !e.shiftKey
          && !activeInputPalette && !hashMenuOpen && !hasCurrentArgumentResults
          && !(ta.value && ta.scrollHeight > ta.clientHeight)) {
          e.preventDefault();
          onScrollTranscript(e.key === "PageUp" ? "up" : "down");
          return;
        }
      }

      if (!isComposing && isStreaming && onAbort && isInterruptKey(nativeEvent)) {
        e.preventDefault();
        onAbort();
        return;
      }

      if (sendShortcut) {
        e.preventDefault();
        if (isStreaming && onQueuedSubmit) {
          void sendQueued(e.altKey ? "followup" : "steer");
        } else {
          handleSend();
        }
      }
    },
    [isMobile, enterSendMode, isStreaming, onQueuedSubmit, onAbort, onScrollTranscript, activeInputPalette, argumentCompletions, argumentCompletionIndex, applyArgumentCompletion, onGetArgumentCompletions, slashCommands, invalidateArgumentCompletion, displayedSlashCommands, slashActiveIndex, applySlashCommand, sendQueued, handleSend, getNextSlashIndex, atMatches, atActiveIndex, applyAtCompletion, hashMenuOpen, hashQuery, hashMatches, hashActiveIndex, applyHashCompletion, inputHistory, historyActiveIndex, applyHistoryInput, extensionUiOpen, value]
  );

  const handleInput = useCallback((event: React.FormEvent<HTMLTextAreaElement>) => {
    pendingPasteRef.current = null;
    const inputType = (event.nativeEvent as InputEvent).inputType ?? "";
    // 达到最大高度后，普通输入不会改变控件尺寸；删除、换行和粘贴时才重新测量。
    const mayShrinkOrReflow = inputType.startsWith("delete")
      || inputType === "insertLineBreak"
      || inputType === "insertParagraph"
      || inputType === "insertFromPaste";
    resizeTextarea(mayShrinkOrReflow);
  }, [resizeTextarea]);

  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    if (compact) return;
    const items = Array.from(e.clipboardData?.items ?? []);
    const files = items.filter((item) => item.kind === "file")
      .map((item) => item.getAsFile()).filter((file): file is File => file !== null);
    const images = files.filter((file) => file.type.startsWith("image/"));
    const uploads = files.filter((file) => !file.type.startsWith("image/"));
    if (images.length || (uploads.length && onAttachFiles)) {
      e.preventDefault();
      if (images.length) void processImageFiles(images, { clipboardFallback: true });
      if (uploads.length) onAttachFiles?.(uploads);
      return;
    }
    const pastedText = e.clipboardData?.getData("text/plain") ?? "";
    if (pastedText.length <= TEXT_ATTACHMENT_THRESHOLD) {
      if (pastedText) {
        // A dictation tool that pastes and then restores the clipboard can write
        // it during this event; Chrome then drops its own insertion (#1513). When
        // no input followed the paste, insert the text the event delivered.
        const ta = e.currentTarget as HTMLTextAreaElement;
        const native = e.nativeEvent;
        const start = ta.selectionStart;
        const end = ta.selectionEnd;
        const paste = {};
        pendingPasteRef.current = paste;
        setTimeout(() => {
          if (pendingPasteRef.current !== paste) return;
          pendingPasteRef.current = null;
          if (!native.defaultPrevented && ta.isConnected) replaceTextareaRange(ta, start, end, pastedText);
        }, 0);
      }
      return;
    }
    e.preventDefault();
    setTextAttachment(pastedText);
    setValue("");
    setAtQuery(null);
    setHashQuery(null);
    setSlashMenuOpen(false);
  }, [compact, processImageFiles, onAttachFiles]);

  // The loader's identity follows session state and changes while the palette
  // is open. Read it through a ref: as a dependency it re-ran the effect below,
  // which reset the highlighted command to the first one and scrolled the
  // palette back to the top mid-scroll.
  const loadSlashCommandsRef = useRef(onLoadSlashCommands);
  useEffect(() => { loadSlashCommandsRef.current = onLoadSlashCommands; }, [onLoadSlashCommands]);

  useEffect(() => {
    if (slashQuery === null) {
      setSlashMenuOpen(false);
      setSlashActiveIndex(0);
      slashCommandsRequestedRef.current = false;
      return;
    }
    setSlashMenuOpen(true);
    setSlashActiveIndex(0);
    const load = loadSlashCommandsRef.current;
    if (!slashCommandsRequestedRef.current && load) {
      slashCommandsRequestedRef.current = true;
      Promise.resolve(load()).catch(() => {
        slashCommandsRequestedRef.current = false;
      });
    }
  }, [slashQuery]);

  // 只为实际加载的技能补标记。先显示命令，再读设置，避免目录扫描阻塞新会话初始化。
  // 同目录重新打开时保留已有排序，等本次读取确认变化后再更新。
  const showSkillFlags = activeInputPalette === "slash" && !slashCommandsLoading
    && slashCommands?.some(command => command.source === "skill");
  useEffect(() => {
    if (!showSkillFlags || !cwd) return;
    const controller = new AbortController();
    const { signal } = controller;
    // 快速选中或收起时省去整次目录扫描，避免同步读技能文件卡住紧接着的首发。
    const refresh = setTimeout(() => {
      void fetch(`/api/skills?cwd=${encodeURIComponent(cwd)}`, { signal })
        .then(async (res) => {
          if (!res.ok) throw new Error(`skills fetch failed: ${res.status}`);
          const data = await res.json() as Partial<SkillsResponse>;
          if (signal.aborted) return;
          // 未标记和 false 的显示相同，只比较需要置灰的技能，避免整份菜单重复渲染。
          const values: Record<string, boolean> = {};
          for (const skill of data.skills ?? []) if (skill.disableModelInvocation) values[skill.name] = true;
          setSkillDormancyState(previous => {
            const known = previous?.cwd === cwd ? previous.values : {};
            const names = Object.keys(values);
            if (names.length === Object.keys(known).length && names.every(name => known[name])) return previous;
            return { cwd, values };
          });
        })
        .catch(error => {
          if (signal.aborted) return;
          console.debug("读取技能状态失败", error);
          setSkillDormancyState(null);
        });
    }, 300);
    return () => {
      clearTimeout(refresh);
      controller.abort();
    };
  }, [showSkillFlags, cwd]);

  useEffect(() => {
    if (slashActiveIndex >= displayedSlashCommands.length) {
      setSlashActiveIndex(Math.max(0, displayedSlashCommands.length - 1));
    }
  }, [displayedSlashCommands.length, slashActiveIndex]);



  const compactSavedTokens = compactResult
    ? Math.max(0, compactResult.tokensBefore - compactResult.estimatedTokensAfter)
    : 0;
  const compactResultText = compactResult
    ? `${compactResult.reason && compactResult.reason !== "manual" ? `${compactResult.reason[0].toUpperCase()}${compactResult.reason.slice(1)} ` : t("chat.compacted")} ${formatCompactCount(compactResult.tokensBefore)} -> ${formatCompactCount(compactResult.estimatedTokensAfter)} tokens (${t("chat.tokensSaved", { saved: formatCompactCount(compactSavedTokens) })})`
    : null;

  // Close dropdowns on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (historyMenuRef.current && !historyMenuRef.current.contains(e.target as Node) && !textareaRef.current?.contains(e.target as Node)) {
        setHistoryMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);
  useEffect(() => {
    if (!textPreviewOpen) return;
    const handlePreviewKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setTextPreviewOpen(false);
    };
    document.addEventListener("keydown", handlePreviewKeyDown);
    return () => document.removeEventListener("keydown", handlePreviewKeyDown);
  }, [textPreviewOpen]);


  const messageStashElement = !compact && cwd && !missingCwd && !extensionUiOpen ? (
    <LazyMessageStash
      key={draftKey ?? cwd}
      cwd={cwd}
      mobile={isMobile}
      hasDraft={Boolean(value.trim() || attachedImages.length || textAttachment)}
      session={stashSession}
      sendMode={stashSendDisabled || extensionsInitializing ? "unavailable" : onQueuedSubmit ? "running" : isStreaming ? "unavailable" : "idle"}
      onSaveDraft={saveCurrentToStash}
      onSendDraft={sendFromStash}
    />
  ) : null;

  // 压缩中提交的消息由服务端停在压缩结束再发出去，没有当前这一轮可以插进去：
  // 主按钮按「后续消息」显示，提交路径不变（仍是 handleSend，服务端会 park 到压缩结束）。
  const sendAfterCompaction = Boolean(isCompacting) && !isStreaming;

  const mobileRunRow = isMobile && !compact && isStreaming;
  const primaryActionButtons = isStreaming && !bashMode ? (
    <div style={{ display: "flex", alignItems: "center", gap: 5, minHeight: isMobile ? 34 : 32, flexShrink: mobileRunRow ? 1 : 0, alignSelf: isMobile || compact ? "flex-end" : "center" }}>
      {onSideChat && (
        <button
          type="button"
          onClick={sendToSideChat}
          disabled={!value.trim() || attachedImages.length > 0}
          title={t("chat.sideChatHint")}
          aria-label={t("chat.sideChat")}
          className={`bg-transparent ${value.trim() && !attachedImages.length ? "cursor-pointer text-text-muted hover:bg-bg-hover hover:text-text" : "cursor-not-allowed text-text-dim"}`}
          style={{
            width: 34,
            height: 32,
            display: "grid", placeItems: "center",
            padding: 0,
            border: "1px solid var(--border)",
            borderRadius: 8,
            transition: "background 0.12s",
          }}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M21 12a8 8 0 0 1-8 8H5.5a2 2 0 0 1-1.4-3.4A8 8 0 1 1 21 12z" /><path d="M13 8.5v7M9.5 12h7" />
          </svg>
        </button>
      )}
      {onQueuedSubmit && (
        <button
          onClick={() => void sendQueued("steer")}
          disabled={!canQueueStreamingMessage}
          title={t("chat.steerHint")}
          aria-label={t("chat.steer")}
          style={{
            display: "flex", alignItems: "center", gap: 5,
            height: 32,
            padding: "0 11px",
            background: canQueueStreamingMessage ? "rgba(234,179,8,0.12)" : "none",
            border: "1px solid rgba(234,179,8,0.35)",
            borderRadius: 8,
            color: canQueueStreamingMessage ? "rgba(180,130,0,1)" : "var(--text-dim)",
            cursor: canQueueStreamingMessage ? "pointer" : "not-allowed",
            fontSize: 12.5, fontWeight: 600, letterSpacing: "-0.01em",
            transition: "background 0.12s",
          }}
        >
          <svg width="11" height="11" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M5 1 L9 5 L5 9" /><line x1="1" y1="5" x2="9" y2="5" />
          </svg>
          <span className="chat-composer-run-label">{t("chat.steer")}</span>
        </button>
      )}
      {onQueuedSubmit && (
        <button
          onClick={() => void sendQueued("followup")}
          disabled={!canQueueStreamingMessage}
          title={`${t("chat.followUpHint")} (${enterSendMode === "ctrlEnter" ? "Ctrl/Cmd+" : ""}Alt/Option+Enter)`}
          aria-label={t("chat.followUp")}
          aria-keyshortcuts={enterSendMode === "ctrlEnter" ? "Control+Alt+Enter Meta+Alt+Enter" : "Alt+Enter"}
          style={{
            display: "flex", alignItems: "center", gap: 5,
            height: 32,
            padding: "0 11px",
            background: canQueueStreamingMessage ? "rgba(129,140,248,0.12)" : "none",
            border: "1px solid rgba(129,140,248,0.35)",
            borderRadius: 8,
            color: canQueueStreamingMessage ? "rgba(99,102,241,1)" : "var(--text-dim)",
            cursor: canQueueStreamingMessage ? "pointer" : "not-allowed",
            fontSize: 12.5, fontWeight: 600, letterSpacing: "-0.01em",
            transition: "background 0.12s",
          }}
        >
          <svg width="11" height="11" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <line x1="5" y1="1" x2="5" y2="6" /><polyline points="2.5 3.5 5 1 7.5 3.5" />
            <line x1="2" y1="9" x2="8" y2="9" />
          </svg>
          <span className="chat-composer-run-label">{t("chat.followUp")}</span>
        </button>
      )}
      {!isMobile && !compact && <ComposerStopButton onAbort={onAbort} />}
    </div>
  ) : (
    <button
      onClick={handleSend}
      disabled={sendButtonDisabled}
      title={sendAfterCompaction ? t("chat.followUpAfterCompaction") : t("chat.send")}
      aria-label={sendAfterCompaction ? t("chat.followUp") : t("chat.send")}
      aria-busy={extensionsInitializing}
      style={{
        flexShrink: 0,
        alignSelf: isMobile || compact ? "flex-end" : "center",
        display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
        ...(isMobile ? { width: 34, height: 34, padding: 0 } : { height: 32, padding: "0 13px" }),
        background: sendButtonDisabled ? "var(--bg-panel)" : "var(--accent)",
        border: sendButtonDisabled ? "1px solid var(--border)" : "none",
        borderRadius: 9,
        color: sendButtonDisabled ? "var(--text-dim)" : "#fff",
        cursor: sendButtonDisabled ? "not-allowed" : "pointer",
        fontSize: 12.5,
        fontWeight: 600,
        letterSpacing: "-0.01em",
        boxShadow: sendButtonDisabled ? "none" : "0 1px 3px rgba(37,99,235,0.25)",
        transition: "background 0.15s, box-shadow 0.15s",
      }}
    >
      <svg width="13" height="13" viewBox={sendAfterCompaction ? "0 0 10 10" : "0 0 14 14"} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        {sendAfterCompaction ? (
          <>
            <line x1="5" y1="1" x2="5" y2="6" />
            <polyline points="2.5 3.5 5 1 7.5 3.5" />
            <line x1="2" y1="9" x2="8" y2="9" />
          </>
        ) : (
          <>
            <line x1="2" y1="7" x2="11" y2="7" />
            <polyline points="7.5 3 12 7 7.5 11" />
          </>
        )}
      </svg>
      {!isMobile && t(sendAfterCompaction ? "chat.followUp" : "chat.send")}
    </button>
  );


  const hasTopStackContent = Boolean(
    missingCwd
    || modelError
    || sendError
    || (modelScopeWarnings && modelScopeWarnings.length > 0)
    || (modelDataDiagnostics && modelDataDiagnostics.length > 0)
    || showImageUnsupportedWarning
    || extensionsInitializing
    || imageAttachmentError
    || ((queuedMessages?.steering.length ?? 0) + (queuedMessages?.followUp.length ?? 0)) > 0
    || compactResultText
    || compactError
    || textAttachment
    // 引用会话的 chip 和附件、排队消息一样占着输入框上方的一行；工具条一旦浮起来
    // （行高 0、内容绝对定位）就会和这一行叠在同一块区域，左侧上下文胶囊被压住。
    || attachedReferences.length > 0
    || retryInfo
  );
  const floatTopToolbar = !compact && attachedImages.length === 0 && !hasTopStackContent;
  const mobileControlsCollapsed = isMobile && !compact && mobileCollapsibleControls && !mobileControlsOpen;
  const selectedModelName = modelState.model
    ? (modelState.list?.find((model) => model.provider === modelState.model?.provider && model.id === modelState.model?.modelId)?.name
      ?? modelState.names?.[modelState.model.modelId]
      ?? modelState.model.modelId)
    : null;
  const mobileModelLabel = modelState.model?.provider && selectedModelName
    ? `${modelState.model.provider}/${selectedModelName}`
    : selectedModelName;
  const mobileMenuElement = isMobile && !compact ? (
    <MobileComposerMenu
      isStreaming={isStreaming}
      modelState={modelState}
      modelActions={modelActions}
      onThinkingLevelChange={creationSettingsLocked ? undefined : onThinkingLevelChange}
      toolPreset={toolPreset}
      customToolNames={customToolNames}
      activeToolNames={activeToolNames}
      pinnedToolNames={pinnedToolNames}
      toolSelectionKnown={toolSelectionKnown}
      toolSelectionPending={toolSelectionPending}
      onToolPresetChange={creationSettingsLocked ? undefined : onToolPresetChange}
      onRefreshTools={onRefreshTools}
      onCompact={onCompact}
      onAbortCompaction={onAbortCompaction}
      isCompacting={isCompacting}
      onAbort={onAbort}
      soundEnabled={soundEnabled}
      onSoundToggle={onSoundToggle}
      notificationEnabled={notificationEnabled}
      notificationPermission={notificationPermission}
      onNotificationToggle={onNotificationToggle}
      endAction={messageStashElement}
    />
  ) : null;
  return (
    <fieldset
      disabled={builtinCommandPending}
      aria-busy={builtinCommandPending}
      className={compact ? undefined : "chat-input-shell"}
      style={{
        // Never taller than the chat: a short window shrinks the queue first (#1428).
        ...(compact ? { flexShrink: 0 } : { display: "flex", flexDirection: "column", minHeight: 0 }),
        // fieldset 默认的 min-inline-size 会被长排队消息撑开，须允许随容器收缩。
        minWidth: 0,
        background: "transparent",
        padding: compact ? 0 : "0 16px 8px",
        paddingLeft: compact ? 0 : isMobile ? 16 : 52, // desktop: 16px base + 36px for left ChatMinimap alignment
      }}
    >
      {/* Hidden file input — 视觉隐藏而非 display:none：安卓 WebView/部分浏览器对 display:none 的 file input 用 JS click() 不会弹出选择器。
          不设 capture，也不设 accept：手机要能选到任意文件（图片按图片附加，其余上传到下载目录）。
          只有「accept=image/*」时安卓只会给出相机/摄像机/相册，没有「文件」这一项。 */}
      {!compact && <input
        id="chat-attach-input"
        ref={fileInputRef}
        type="file"
        multiple
        style={{
          position: "absolute",
          width: 1,
          height: 1,
          opacity: 0,
          overflow: "hidden",
          clipPath: "inset(50%)",
          whiteSpace: "nowrap",
        }}
        onChange={handleFilePick}
      />}
      <div style={{ ...(compact ? undefined : { display: "flex", flexDirection: "column", minHeight: 0, width: "100%" }), maxWidth: "var(--chat-content-max-width, 820px)", margin: "0 auto" }}>
        <MissingCwdBanner cwd={missingCwd} onFork={onForkMissingCwd} />
        {!compact && <ModelErrorBanner error={modelError} />}
        {sendError && <ModelNoticeBanner tone="error" title={t("chat.sendFailed")} body={sendError} />}
        {!compact && <ModelScopeWarningBanner warnings={modelScopeWarnings} />}
        {!compact && <ModelDataDiagnosticBanner diagnostics={modelDataDiagnostics} />}
        {showImageUnsupportedWarning && (() => {
          const entry = modelState.list.find((item) => (
            item.provider === modelState.model?.provider && item.id === modelState.model?.modelId
          ));
          return (
            <ModelNoticeBanner
              tone="warning"
              title={t("chat.imageNotSupportedTitle")}
              body={t("chat.imageNotSupportedBody", { model: entry?.name || modelState.model?.modelId || "" })}
              onClose={() => setImageWarningDismissed(true)}
            />
          );
        })()}
        {extensionsInitializing && (
          <div
            role="status"
            aria-live="polite"
            style={{
              marginBottom: 8,
              padding: "7px 10px",
              background: "var(--bg-panel)",
              border: "1px solid var(--border)",
              borderRadius: 6,
              color: "var(--text-muted)",
              fontSize: 12,
              lineHeight: 1.5,
            }}
          >
            {t("chat.sessionInitializing")}
          </div>
        )}
        {imageAttachmentError && (
          <div
            role="alert"
            style={{
              marginBottom: 8,
              padding: "7px 10px",
              background: "rgba(239,68,68,0.07)",
              border: "1px solid rgba(239,68,68,0.3)",
              borderRadius: 6,
              color: "#ef4444",
              fontSize: 12,
              lineHeight: 1.5,
              display: "flex",
              alignItems: "center",
              gap: 8,
            }}
          >
            <span style={{ flex: 1 }}>{imageAttachmentError}</span>
            <button
              type="button"
              onClick={() => setImageAttachmentError(null)}
              aria-label={t("chat.dismissImageAttachmentError")}
              title={t("chat.dismissImageAttachmentError")}
              style={{ border: 0, padding: 0, background: "transparent", color: "inherit", cursor: "pointer", fontSize: 16, lineHeight: 1 }}
            >
              ×
            </button>
          </div>
        )}
        {/* Queued steering / follow-up messages (delivered by pi on upcoming turns) */}
        {((queuedMessages?.steering.length ?? 0) + (queuedMessages?.followUp.length ?? 0)) > 0 && (
          <div style={{
            display: "flex",
            flexDirection: "column",
            minHeight: 72, // the header and one whole row
            marginBottom: 8,
            border: "1px solid var(--border)",
            borderRadius: 6,
            background: "var(--bg-panel)",
            padding: "5px 0",
          }}>
            <div style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "2px 8px 4px 10px",
            }}>
              <span style={{
                fontSize: 10,
                fontFamily: "var(--font-mono)",
                color: "var(--text-dim)",
                textTransform: "uppercase",
                letterSpacing: 0.4,
              }}>
                {t("chat.queued", { count: (queuedMessages?.steering.length ?? 0) + (queuedMessages?.followUp.length ?? 0) })}
              </span>
              {onRecallQueue && (
                <button
                  onClick={onRecallQueue}
                   title={t("chat.recallTitle")}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    padding: "4px 12px",
                    fontSize: 12,
                    color: "var(--text)",
                    background: "transparent",
                    border: "1px solid var(--border)",
                    borderRadius: 7,
                    cursor: "pointer",
                    transition: "background 0.12s, border-color 0.12s",
                    whiteSpace: "nowrap",
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.background = "var(--bg-hover)";
                    e.currentTarget.style.borderColor = "color-mix(in srgb, var(--accent) 45%, var(--border))";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = "transparent";
                    e.currentTarget.style.borderColor = "var(--border)";
                  }}
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="9 14 4 9 9 4" />
                    <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
                  </svg>
                   {t("chat.recall")}
                </button>
              )}
            </div>
            {/* Only the rows scroll: a long queue must not push the input and its buttons off screen (#1428). */}
            <div style={{
              maxHeight: "min(180px, calc(var(--app-viewport-height, 100dvh) * 0.25))",
              overflowY: "auto",
              overscrollBehavior: "contain",
            }}>
              {queuedMessages?.steering.map((message, i) => (
                <QueuedMessageRow key={`steer-${i}`} kind="steer" message={message} />
              ))}
              {queuedMessages?.followUp.map((message, i) => (
                <QueuedMessageRow key={`followup-${i}`} kind="follow-up" message={message} />
              ))}
            </div>
          </div>
        )}
        {/* Retry banner */}
        {retryInfo && (
          <div style={{
            marginBottom: 8, padding: "5px 10px",
            background: "rgba(234,179,8,0.08)", border: "1px solid rgba(234,179,8,0.25)",
            borderRadius: 6, fontSize: 12, color: "rgba(180,130,0,0.9)",
            display: "flex", alignItems: "center", gap: 6,
          }}>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
              <path d="M3 3v5h5" />
            </svg>
             {t("chat.retrying", { attempt: retryInfo.attempt, max: retryInfo.maxAttempts })}{retryInfo.errorMessage && <span style={{ opacity: 0.7, marginLeft: 4 }}>— {retryInfo.errorMessage}</span>}
          </div>
        )}
        {compactResultText && (
          <div style={{
            marginBottom: 8, padding: "5px 10px",
            background: "rgba(16,185,129,0.08)", border: "1px solid rgba(16,185,129,0.24)",
            borderRadius: 6, fontSize: 12, color: "rgba(5,150,105,0.95)",
            display: "flex", alignItems: "center", gap: 6,
          }}>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <polyline points="20 6 9 17 4 12" />
            </svg>
            {compactResultText}
          </div>
        )}
        {compactError && (
          <div
            role="alert"
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 6,
              marginBottom: 8,
              padding: onDismissCompactError ? "3px 3px 3px 10px" : "7px 10px",
              background: "rgba(239,68,68,0.07)",
              border: "1px solid rgba(239,68,68,0.3)",
              borderRadius: 6,
              color: "#ef4444",
              fontFamily: "var(--font-mono)",
              fontSize: 12,
              lineHeight: 1.5,
            }}
          >
            <span style={{ minWidth: 0, flex: 1, padding: onDismissCompactError ? "4px 0" : 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{compactError}</span>
            {onDismissCompactError && <DismissButton onClick={onDismissCompactError} title={t("chat.dismissCompactError")} />}
          </div>
        )}
        {/* 文本附件以轻量条目展示，避免把原文重新放入 textarea。 */}
        {textAttachment && (
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6, padding: "7px 9px", background: "var(--bg-panel)", border: "1px solid var(--border)", borderRadius: 6, maxWidth: "100%" }}>
            <button type="button" onClick={() => setTextPreviewOpen(true)} title="查看文本内容" style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1, padding: 0, border: "none", background: "none", color: "var(--text)", cursor: "pointer", textAlign: "left" }}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, color: "var(--accent)" }}>
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                <polyline points="14 2 14 8 20 8" />
                <line x1="8" y1="13" x2="16" y2="13" /><line x1="8" y1="17" x2="14" y2="17" />
              </svg>
              <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontFamily: "var(--font-mono)", fontSize: 12 }}>pasted-text.txt · {(new Blob([textAttachment]).size / 1024).toFixed(1)} KB</span>
            </button>
            <button type="button" onClick={() => setTextAttachment(null)} aria-label="移除文本附件" title="移除文本附件" style={{ flexShrink: 0, width: 20, height: 20, padding: 0, border: "none", background: "none", color: "var(--text-muted)", cursor: "pointer" }}>
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><line x1="2" y1="2" x2="10" y2="10" /><line x1="10" y1="2" x2="2" y2="10" /></svg>
            </button>
          </div>
        )}
        {/* Quoted sessions: chips beside the attachments, removed with the × */}
        {attachedReferences.length > 0 && (
          <div style={{ display: "flex", gap: 6, marginBottom: 6, flexWrap: "wrap" }}>
            {attachedReferences.map((reference) => (
              <span
                key={reference.id}
                title={referenceTooltip(reference)}
                style={{
                  display: "flex", alignItems: "center", gap: 4,
                  maxWidth: 260, padding: "3px 4px 3px 7px",
                  border: "1px solid rgba(59,130,246,0.28)", borderRadius: 6,
                  background: "color-mix(in srgb, var(--accent) 8%, var(--bg-panel))",
                  color: "var(--text)", fontSize: 12,
                }}
              >
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, color: "var(--accent)" }} aria-hidden="true">
                  <path d="M8 8h8M8 12h8M8 16h5" /><rect x="4" y="4" width="16" height="16" rx="2" />
                </svg>
                <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {referenceTitle(reference)}
                </span>
                <button
                  type="button"
                  onClick={() => removeSessionReference(reference.id)}
                  aria-label={t("chat.removeReference")}
                  title={t("chat.removeReference")}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "center",
                    width: 16, height: 16, flexShrink: 0, padding: 0,
                    border: "none", borderRadius: 4, background: "none",
                    color: "var(--text-dim)", cursor: "pointer",
                  }}
                >
                  <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                    <line x1="1" y1="1" x2="7" y2="7" /><line x1="7" y1="1" x2="1" y2="7" />
                  </svg>
                </button>
              </span>
            ))}
          </div>
        )}
        {/* 插入/粘贴的图片放在毛玻璃工具栏正上方，多图自动向上换行，绝不挤压下方左右毛玻璃胶囊 */}
        {attachedImages.length > 0 && (
          <div
            className="composer-images-row"
            style={{
              display: "flex",
              gap: 8,
              flexWrap: "wrap",
              alignItems: "flex-end",
              padding: compact ? "4px 0 6px" : "4px 2px 6px",
            }}
          >
            {/* 同图可从多条队列恢复，base64 预览 URL 不唯一，必须区分各附件位置。 */}
            {attachedImages.map((img, i) => (
              <div key={`${i}:${img.previewUrl}`} style={{ position: "relative", flexShrink: 0 }}>
                <ImagePreview src={img.previewUrl}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={img.previewUrl}
                    alt=""
                    style={{ width: 56, height: 56, objectFit: "cover", borderRadius: 8, border: "1px solid var(--border)", display: "block" }}
                  />
                </ImagePreview>
                <button
                  type="button"
                  aria-label={t("chat.removeImage")}
                  onClick={() => removeImage(i)}
                  style={{
                    position: "absolute", top: -5, right: -5,
                    width: 18, height: 18, borderRadius: "50%",
                    background: "var(--bg)", border: "1px solid var(--border)",
                    boxShadow: "0 1px 3px rgba(0,0,0,0.14)",
                    display: "flex", alignItems: "center", justifyContent: "center",
                    cursor: "pointer", padding: 0, color: "var(--text-muted)",
                  }}
                >
                  <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                    <line x1="1" y1="1" x2="7" y2="7" /><line x1="7" y1="1" x2="1" y2="7" />
                  </svg>
                </button>
              </div>
            ))}
          </div>
        )}
        {/* 输入框正上方同一排：左侧毛玻璃文件夹+分支+Worktree 胶囊，右侧毛玻璃工具条，中间通透 */}
        {!compact && (
          <div
            className={floatTopToolbar ? "composer-top-row composer-top-row--floating" : "composer-top-row"}
            data-running={isStreaming || undefined}
            style={{
              display: "flex",
              alignItems: "flex-end",
              justifyContent: "space-between",
              gap: 10,
              marginBottom: 5,
              padding: "0 2px",
            }}
          >
            <div className="composer-top-leading" style={{ flex: "0 1 auto", minWidth: 0, display: "flex", alignItems: "center" }}>
              {leadingTopToolbar ?? (
                newSessionWorktrees && newSessionWorktrees.length > 0 ? (
                  <ComposerContextPill
                    cwd={newSessionCwd ?? cwd}
                    isNewSession
                    worktrees={newSessionWorktrees}
                    onSelectWorktree={(wt) => onNewSessionCwdChange?.(wt.path)}
                    compact={isMobile}
                  />
                ) : null
              )}
            </div>
            {!compact && !isMobile && (
              <ComposerTopUtilities
                isStreaming={isStreaming}
                contextUsage={contextUsage}
                sessionStats={sessionStats}
                toolPreset={toolPreset}
                customToolNames={customToolNames}
                activeToolNames={activeToolNames}
                pinnedToolNames={pinnedToolNames}
                toolSelectionKnown={toolSelectionKnown}
                toolSelectionPending={toolSelectionPending}
                onToolPresetChange={creationSettingsLocked ? undefined : onToolPresetChange}
                onRefreshTools={onRefreshTools}
                onCompact={onCompact}
                onAbortCompaction={onAbortCompaction}
                isCompacting={isCompacting}
                soundEnabled={soundEnabled}
                onSoundToggle={onSoundToggle}
                notificationEnabled={notificationEnabled}
                notificationPermission={notificationPermission}
                onNotificationToggle={onNotificationToggle}
                endAction={messageStashElement}
              />
            )}
            {/* 移动端：上下文用量和「更多」不在这一行，挪到输入框下方那行小字里（见 composer-mobile-meta）。 */}
          </div>
        )}

        {/* Main input */}
        <div style={{ position: "relative", minWidth: 0 }}>
          <LazyHistoryPalette
            open={activeInputPalette === "history"}
            items={inputHistory}
            activeIndex={historyActiveIndex}
            onActiveIndexChange={setHistoryActiveIndex}
            onSelect={applyHistoryInput}
            containerRef={historyMenuRef}
            onDraftMaxHeightChange={handlePaletteDraftMaxHeight}
          />
          {activeInputPalette === "slash" && (
            <LazySlashPalette
              open
              loading={slashCommandsLoading}
              matchCount={filteredSlashCommands.length}
              countLabel={slashCommandCountLabel}
              groups={groupedSlashCommands}
              activeIndex={slashActiveIndex}
              skillDormancy={skillDormancy}
              onActiveIndexChange={setSlashActiveIndex}
              onSelect={applySlashCommand}
              itemRefs={slashItemRefs}
              onDraftMaxHeightChange={handlePaletteDraftMaxHeight}
            />
          )}
          {activeInputPalette === "file" && atPathQuery === null && (
            <LazyFileMentionPalette
              open
              query={atQuery}
              cwd={cwd}
              fileIndex={fileIndex}
              indexLoading={fileIndexLoading}
              matches={atMatches}
              activeIndex={atActiveIndex}
              serverResultInUse={serverResultInUse}
              needsServerSearch={needsServerSearch}
              onActiveIndexChange={setAtActiveIndex}
              onSelect={applyAtCompletion}
              onDraftMaxHeightChange={handlePaletteDraftMaxHeight}
            />
          )}
          {activeInputPalette === "file" && atPathQuery !== null && (
            <PathMentionPalette
              matches={atMatches}
              loading={pathListingLoading}
              matchCount={atMatchCount}
              truncated={atMatchCountCapped}
              activeIndex={atActiveIndex}
              onActiveIndexChange={setAtActiveIndex}
              onSelect={applyAtCompletion}
              onDraftMaxHeightChange={handlePaletteDraftMaxHeight}
            />
          )}
          {argumentCompletionVisible && !extensionUiOpen && (
            <div ref={argumentCompletionMenuRef} role="listbox" aria-label={t("chat.slashCommands", { label: slashCommandCountLabel })} style={{ ...paletteShellStyle(argumentCompletionMaxHeight === null ? "min(48vh, 360px)" : `min(48vh, 360px, ${argumentCompletionMaxHeight}px)`), zIndex: 121 }}>
              <div style={paletteHeaderStyle()}>
                <span>{t("chat.slashCommands", { label: argumentCompletions.length === 1 ? t("chat.match") : t("chat.matches", { count: argumentCompletions.length }) })}</span>
                <span style={{ fontFamily: "var(--font-mono)" }}>{t("chat.tabEnter")}</span>
              </div>
              <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", padding: 8, display: "flex", flexDirection: "column", gap: 6 }}>
                {argumentCompletions.map((item, index) => (
                  <button key={`${item.value}:${index}`} ref={(node) => { argumentCompletionItemRefs.current[index] = node; }} type="button" role="option" aria-selected={index === argumentCompletionIndex}
                    onMouseDown={(event) => { event.preventDefault(); applyArgumentCompletion(item); }}
                    onMouseEnter={() => setArgumentCompletionIndex(index)}
                    style={paletteCardStyle(index === argumentCompletionIndex)}>
                    <span style={{ fontSize: 13, overflowWrap: "anywhere", wordBreak: "break-word" }}>{item.label}</span>
                    {item.description && <span style={{ color: "var(--text-dim)", fontSize: 11, lineHeight: 1.35 }}>{item.description}</span>}
                  </button>
                ))}
              </div>
            </div>
          )}
          {hashMenuOpen && hashQuery !== null && !extensionUiOpen && (() => {
            const loading = hashLoading && hashSessions === null;
            const matchCountLabel = hashMatches.length === 1 ? t("chat.match") : t("chat.matches", { count: hashMatches.length });
            return (
              <div
                ref={hashMenuRef}
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  bottom: "calc(100% + 8px)",
                  zIndex: 120,
                  background: "var(--bg)",
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                  boxShadow: "0 -6px 20px rgba(0,0,0,0.12)",
                  overflow: "hidden",
                  boxSizing: "border-box",
                  display: "flex",
                  flexDirection: "column",
                  maxHeight: hashMenuMaxHeight === null
                    ? "min(48vh, 400px)"
                    : `min(48vh, 400px, ${hashMenuMaxHeight}px)`,
                }}
              >
                <div
                  style={{
                    padding: "8px 10px",
                    borderBottom: "1px solid var(--border)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    fontSize: 11,
                    color: "var(--text-dim)",
                    flexShrink: 0,
                  }}
                >
                  <span>
                    {loading
                      ? t("chat.loadingSessions")
                      : t("chat.sessions", { label: matchCountLabel })}
                  </span>
                  <span style={{ fontFamily: "var(--font-mono)" }}>{t("chat.tabEnter")}</span>
                </div>
                <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", padding: 4 }}>
                  {!loading && hashMatches.length === 0 ? (
                    <div style={{ padding: "6px 8px", fontSize: 12, color: "var(--text-dim)" }}>
                      {t("chat.noMatchingSessions")}
                    </div>
                  ) : (
                    hashMatches.map((session, index) => {
                      const active = index === hashActiveIndex;
                      const title = session.name || session.firstMessage || session.id;
                      const cwdBase = session.cwd.split(/[\\/]/).pop() || session.cwd;
                      return (
                        <button
                          key={session.id}
                          ref={(node) => {
                            hashItemRefs.current[index] = node;
                          }}
                          type="button"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            void applyHashCompletion(session);
                          }}
                          onMouseEnter={() => setHashActiveIndex(index)}
                          style={{
                            width: "100%",
                            display: "flex",
                            flexDirection: "column",
                            gap: 2,
                            padding: "6px 8px",
                            border: "none",
                            borderRadius: 6,
                            background: active ? "var(--bg-selected)" : "none",
                            color: "var(--text)",
                            cursor: "pointer",
                            textAlign: "left",
                            fontSize: 12.5,
                          }}
                        >
                          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {title}
                          </span>
                          <span style={{
                            minWidth: 0,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                            fontSize: 11,
                            color: "var(--text-dim)",
                            fontFamily: "var(--font-mono)",
                          }}>
                            {cwdBase} · {formatShortRelativeTime(session.modified, locale)}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })()}
          <div
            className={compact ? undefined : "composer-card"}
            style={{
              minWidth: 0,
              display: "flex",
              flexDirection: "column",
              background: "var(--bg)",
              border: compact ? "none" : `1px solid ${bashMode ? "var(--tool-bg)" : isStreaming && onQueuedSubmit
                ? "rgba(234,179,8,0.42)"
                : "color-mix(in srgb, var(--border) 78%, transparent)"}`,
              borderRadius: compact ? 0 : isMobile ? 14 : 16,
              boxShadow: compact ? "none" : "0 1px 2px rgba(15,23,42,0.04), 0 8px 24px -12px rgba(15,23,42,0.10)",
              transition: "border-color 0.15s, background 0.15s, box-shadow 0.15s",
            } as React.CSSProperties}
          >
          <div
            className={stackedComposer ? undefined : "chat-composer-row"}
            style={{
              minWidth: 0,
              display: "flex",
              flexDirection: stackedComposer ? "column" : "row",
              gap: 8,
              alignItems: stackedComposer ? "stretch" : "center",
              padding: compact ? 0 : isMobile ? (mobileCollapsibleControls ? "5px 5px 5px 5px" : "6px 6px 6px 12px") : "10px 14px 4px",
            }}
          >
          {isMobile && !compact && mobileCollapsibleControls && (
            <button
              type="button"
              className="composer-controls-toggle"
              aria-expanded={mobileControlsOpen}
              aria-label={t(mobileControlsOpen ? "chat.hideComposerControls" : "chat.showComposerControls")}
              title={t(mobileControlsOpen ? "chat.hideComposerControls" : "chat.showComposerControls")}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => setMobileControlsOpen((open) => !open)}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true" style={{ transform: mobileControlsOpen ? "rotate(45deg)" : "none", transition: "transform 0.15s" }}>
                <path d="M12 5v14M5 12h14" />
              </svg>
            </button>
          )}
          <textarea
            ref={textareaRef}
            className="chat-input-textarea"
            aria-label={compact ? t("chat.askInSideChat") : undefined}
            value={value}
            readOnly={queuedSubmitPending}
            onChange={(e) => {
              valueRef.current = e.target.value;
              argumentCompletionSuppressedRef.current = null;
              invalidateArgumentCompletion();
              setValue(e.target.value);
              const textarea = e.currentTarget;
              // 某些移动端/自动填充输入事件会在光标更新前触发 change。
              requestAnimationFrame(() => setSlashCursor(textarea.selectionStart));
              setHistoryMenuOpen(false);
              updateAtQuery(e.target.value, e.target.selectionStart);
              updateHashQuery(e.target.value, e.target.selectionStart);
            }}
            onSelect={(e) => {
              const el = e.currentTarget;
              setSlashCursor(el.selectionStart);
              invalidateArgumentCompletion();
              updateAtQuery(el.value, el.selectionStart);
              updateHashQuery(el.value, el.selectionStart);
            }}
            onKeyDown={handleKeyDown}
            onCompositionStart={() => {
              isComposingRef.current = true;
              invalidateArgumentCompletion();
            }}
            onCompositionEnd={(e) => {
              isComposingRef.current = false;
              argumentCompletionSuppressedRef.current = null;
              lastCompositionEndAtRef.current = Date.now();
              const el = e.currentTarget;
              setValue(el.value);
              invalidateArgumentCompletion();
              updateAtQuery(el.value, el.selectionStart);
              updateHashQuery(el.value, el.selectionStart);
            }}
            onInput={handleInput}
            onPaste={handlePaste}
            placeholder={
              isCompacting
                ? t("chat.compactingPlaceholder")
                : isStreaming && onQueuedSubmit
                ? t("chat.steerPlaceholder")
                : isStreaming ? t("chat.agentPlaceholder")
                : t("chat.messagePlaceholder")
            }
            rows={1}
            style={{
              flex: stackedComposer ? "none" : 1,
              minWidth: 0,
              width: "100%",
              background: "none",
              border: "none",
              outline: "none",
              resize: "none",
              color: "var(--text)",
              fontSize: "var(--chat-content-font-size, 14px)",
              lineHeight: 1.6,
              fontFamily: "inherit",
              minHeight: compact ? 96 : 24,
              maxHeight: textareaMaxHeight === null ? COMPOSER_MAX_HEIGHT : `min(${COMPOSER_MAX_HEIGHT}, ${textareaMaxHeight}px)`,
              overflowX: "hidden",
              overflowY: "hidden",
            }}
          />

          {(compact || (isMobile && !mobileRunRow)) && primaryActionButtons}
          </div>
          {mobileRunRow && (
            <div className="chat-mobile-run-row">
              <ComposerStopButton onAbort={onAbort} />
              {primaryActionButtons}
            </div>
          )}

          {/* 一体化卡片内部底栏：桌面端放附件/模型/推理/Fast + 右侧发送/停止；移动端放附件/模型 + 折叠控制菜单 */}
          {/* 用户点 + 展开过这一排：键盘打开时也不收起（globals.css 的 is-user-expanded），
              否则输入中点 + 只会把按钮切成「收起」，控件却被键盘规则藏着。 */}
          {!compact && !mobileControlsCollapsed && <div className={isMobile && mobileCollapsibleControls ? "chat-input-controls is-user-expanded" : "chat-input-controls"} style={{
            padding: isMobile ? "4px 6px 6px 6px" : "4px 8px 7px 8px",
            borderTop: isMobile ? "1px solid color-mix(in srgb, var(--border) 45%, transparent)" : undefined,
            display: isMobile ? "grid" : "flex",
            gridTemplateColumns: isMobile ? "minmax(0, 1fr) auto" : undefined,
            alignItems: "center",
            gap: isMobile ? 4 : 6,
          }}>
            {/* 工具组：窄屏键盘打开时会被收起，主操作不在这一组里。 */}
            <div className="chat-input-controls-tools" style={{ flex: isMobile ? "1 1 auto" : "1 1 auto", minWidth: 0, display: "flex", alignItems: "center", gap: 2 }}>
              {/* 图片附件按钮：点击时在同一次用户手势里直接 input.click()。
                  不用 <label htmlFor>：原生标签激活会先挪焦点，手机上等于收/开一次键盘，
                  视口一变整棵聊天重排，选择框要等主线程空下来才弹（长会话里就是几秒、甚至弹不出）。
                  pointerdown 上 preventDefault 让焦点留在原处，手势直接交给文件选择。 */}
              <button
                type="button"
                aria-label={t(onAttachFiles ? "chat.attachFiles" : "chat.attachImage")}
                onClick={() => fileInputRef.current?.click()}
                onPointerDown={(event) => event.preventDefault()}
                title={t(onAttachFiles ? "chat.attachFiles" : "chat.attachImage")}
                style={{
                  flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center",
                  width: controlSize, height: controlSize, padding: 0,
                  background: "none", border: "none",
                  borderRadius: 9,
                  color: attachedImages.length ? "var(--accent)" : "var(--text-muted)",
                  cursor: "pointer",
                  transition: "background 0.12s, color 0.12s",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = "var(--bg-hover)";
                  e.currentTarget.style.color = attachedImages.length ? "var(--accent)" : "var(--text)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = "none";
                  e.currentTarget.style.color = attachedImages.length ? "var(--accent)" : "var(--text-muted)";
                }}
              >
                <svg width={isMobile ? 18 : 15} height={isMobile ? 18 : 15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                </svg>
              </button>
              <ModelPicker
                isMobile={isMobile}
                options={modelPickerOptions}
                value={modelState.model}
                onChange={onModelChange}
                onReselect={onModelChange}
                allOptions={allModelList?.map((m) => ({ provider: m.provider, providerName: m.providerName, modelId: m.id, name: m.name }))}
                onShowAll={onLoadAllModels}
                disabled={creationSettingsLocked}
                busy={modelState.modelSwitching}
                isAutoSelection={modelState.isAutoModelSelection}
                variant="toolbar"
              />
              <>
                <span style={{ width: 1, height: 14, background: "color-mix(in srgb, var(--border) 80%, transparent)", margin: isMobile ? "0 2px" : "0 3px", flexShrink: 0 }} aria-hidden="true" />
                {/* 移动端也常驻：它从「更多」菜单里搬出来，下方那一行才留得出模型名称与 Stop 的位置。 */}
                <ThinkingControl
                  isMobile={isMobile}
                  align="left"
                  modelState={modelState}
                  isStreaming={isStreaming}
                  onChange={creationSettingsLocked ? undefined : onThinkingLevelChange}
                />
                {!isMobile && !isStreaming && (
                  <FastModeControl
                    isMobile={false}
                    modelState={modelState}
                    onChange={modelActions.changeFastEnabled}
                  />
                )}
              </>
            </div>

            {isMobile ? (
              <InputControls
                isMobile
                isStreaming={isStreaming}
                modelState={modelState}
                modelActions={modelActions}
                onThinkingLevelChange={creationSettingsLocked ? undefined : onThinkingLevelChange}
                toolPreset={toolPreset}
                customToolNames={customToolNames}
                activeToolNames={activeToolNames}
                pinnedToolNames={pinnedToolNames}
                toolSelectionKnown={toolSelectionKnown}
                toolSelectionPending={toolSelectionPending}
                onToolPresetChange={creationSettingsLocked ? undefined : onToolPresetChange}
                onRefreshTools={onRefreshTools}
                onCompact={onCompact}
                onAbortCompaction={onAbortCompaction}
                isCompacting={isCompacting}
                onAbort={onAbort}
                soundEnabled={soundEnabled}
                onSoundToggle={onSoundToggle}
                notificationEnabled={notificationEnabled}
                notificationPermission={notificationPermission}
                onNotificationToggle={onNotificationToggle}
              />
            ) : (
              // 发送/停止/队列：独立成组，横屏手机弹出键盘时也只收起左侧工具组。
              <div className="chat-input-controls-actions" style={{ flex: "0 0 auto", display: "flex", alignItems: "center", gap: 4 }}>
                {primaryActionButtons}
              </div>
            )}
          </div>}
          </div>
        </div>

        {/* 已有会话的底栏摘要独立于展开后的模型选择器，右侧保留用量和更多菜单。 */}
        {isMobile && !compact && (
          <div className="composer-mobile-meta">
            {mobileCollapsibleControls ? (
              <button
                type="button"
                className="composer-mobile-meta-model"
                aria-expanded={mobileControlsOpen}
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => setMobileControlsOpen(true)}
                title={t("chat.showComposerControls")}
              >
                <span key={mobileModelLabel} className="composer-mobile-meta-name">
                  {mobileModelLabel ?? t("chat.showComposerControls")}
                </span>
                {selectedModelName && modelState.thinkingLevel && modelState.thinkingLevel !== "off" && (
                  <span className="composer-mobile-meta-thinking">{modelState.thinkingLevel}</span>
                )}
              </button>
            ) : <span style={{ flex: 1 }} />}
            {contextUsage && contextUsage.contextWindow > 0 && contextUsage.percent !== null && (
              <ContextUsageIndicator contextUsage={contextUsage} sessionStats={sessionStats} compact />
            )}
            {mobileMenuElement}
          </div>
        )}

        {/* Bash mode status label */}
        {bashMode && (
          <div className="text-xs px-2 py-1" style={{ color: bashExcluded ? "var(--text-muted)" : "var(--accent)", marginTop: 4 }}>
             {t("chat.shell")} · {bashExcluded ? t("chat.outputLocal") : t("chat.outputModel")}
          </div>
        )}
      </div>
      {textPreviewOpen && textAttachment && (
        <div role="dialog" aria-modal="true" aria-label="文本附件预览" onMouseDown={(event) => { if (event.target === event.currentTarget) setTextPreviewOpen(false); }} style={{ position: "fixed", inset: 0, zIndex: 1200, display: "flex", alignItems: "center", justifyContent: "center", padding: 16, background: "rgba(0,0,0,0.42)" }}>
          <section style={{ width: "min(900px, 100%)", height: "min(720px, calc(100vh - 32px))", display: "flex", flexDirection: "column", overflow: "hidden", background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 8, boxShadow: "0 12px 40px rgba(0,0,0,0.24)" }}>
            <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "10px 14px", borderBottom: "1px solid var(--border)" }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontFamily: "var(--font-mono)", fontSize: 13, color: "var(--text)" }}>pasted-text.txt</div>
                <div style={{ marginTop: 3, fontSize: 11, color: "var(--text-muted)" }}>{textAttachment.length.toLocaleString()} 个字符</div>
              </div>
              <button type="button" onClick={() => setTextPreviewOpen(false)} aria-label="关闭文本预览" title="关闭文本预览" style={{ width: 28, height: 28, padding: 0, border: "none", borderRadius: 6, background: "none", color: "var(--text-muted)", cursor: "pointer" }}>
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><line x1="2" y1="2" x2="12" y2="12" /><line x1="12" y1="2" x2="2" y2="12" /></svg>
              </button>
            </header>
            <pre style={{ flex: 1, minHeight: 0, margin: 0, padding: 14, overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere", color: "var(--text)", fontFamily: "var(--font-mono)", fontSize: 12, lineHeight: 1.55 }}>{textAttachment}</pre>
          </section>
        </div>
      )}
    </fieldset>
  );
}));
