"use client";
import { registerAbortHandler } from "@/hooks/useKeyboardShortcuts";
import { isHiddenRelation, SIDE_BOUNDARY_MESSAGE_TYPE } from "@/lib/session-family";
import { freshDraftKey } from "@/lib/draft-store";
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { AgentMessage, AssistantContentBlock, AssistantMessage, BashExecutionMessage, ExtensionUiRequest, SessionInfo, SessionTreeNode, ToolResultMessage, WorktreeInfo, WorktreeState } from "@/lib/types";
import type { FileLinkTarget } from "@/lib/file-links";
import { normalizeCustomPanelLines, parseAnsiLine, stripAnsi } from "@/lib/ansi";
import { asBracketedPaste, toTerminalKeyData } from "@/lib/terminal-input";
import { applyTerminalModifiers, terminalExtraKeySequence, type TerminalExtraKey } from "@/lib/terminal-extra-keys";
import { collapsesProcessDetails, countToolCallBlocks, hasAssistantAnswer, getAssistantErrorMessage, isAssistantAborted, isAssistantTruncated, hasAssistantFinalAnswer, getDisplayableAssistantBlocks, isAssistantBodyBlock, isHiddenCustomMessage, getTurnAnchors, hasTurnRef, LIVE_OUTPUT_PREVIEW_LINES, liveOutputPreview } from "@/lib/message-display";
import { canFoldTaskReturnGroup, isTaskReturnFailure, taskReturnSources, taskReturnRuns, taskReturnRevealToken, taskTurnTrailingReplyIndex, type TaskReturnInfo } from "@/lib/task-return";
import { windowOffsetForGroup } from "@/lib/render-window-offset";
import { formatTurnDuration, getTurnDurationMs } from "@/lib/turn-duration";
import { compactNotificationText, getAssistantNotificationPreview, NOTIFICATION_TITLE_CHARS } from "@/lib/notification-text";
import { collectDroppedItems, splitDroppedItems, uploadFiles, type DroppedItem } from "@/lib/file-upload-client";
import type { SessionReferenceTarget } from "@/lib/session-reference-target";
import { useSkipOffscreenRows } from "@/hooks/useSkipOffscreenRows";
import { buildAtMentionText } from "@/lib/file-fuzzy";
import { resolveUploadTarget } from "@/lib/upload-target-client";
import { MessageView } from "./MessageView";
import { TaskReturnRun, TaskReturnTurn } from "./TaskReturnTurn";
import { StreamingReply } from "./StreamingReply";
import { selectHasStreamingContent, selectIsStreaming, useStreamingSelector } from "@/hooks/useStreamingSelector";
import { MarkdownBody } from "./MarkdownBody";
import { AskInputFlyout } from "./AskInputFlyout";
import { AskDialog } from "./AskDialog";
import { AskQuestionnaire } from "./AskQuestionnaire";
import { ExtensionCard } from "./ExtensionCard";
import { ChatInput, type ChatInputHandle } from "./ChatInput";
import { useMessageRefs } from "@/hooks/useMessageRefs";
import { LazyChatMinimap, LazyDirectoryPicker } from "./lazy";
import { ChatScrollFollowButton } from "./ChatScrollFollowButton";
import { ExtensionStatusBar } from "./ExtensionStatusBar";
import { TerminalExtraKeys, useTerminalExtraKeysVisible, useTerminalModifiers } from "./TerminalExtraKeys";
import { DevServersShelf } from "./DevServersShelf";
import { ComposerContextPill } from "./ComposerContextPill";
import { WorkspaceHud, type WorkspaceHudSubagentItem } from "./WorkspaceHud";
import { useWorkspaceGit } from "@/hooks/useWorkspaceGit";
import { useDevServers } from "@/hooks/useDevServers";
import { useScheduledTasks } from "@/hooks/useScheduledTasks";
import { useBackgroundCommands } from "@/hooks/useBackgroundCommands";
import { collectSessionArtifacts, countSessionFileMutations, loadHiddenArtifactIds, saveHiddenArtifactIds, type SessionArtifact } from "@/lib/session-artifacts";
import { TODO_WIDGET_KEY } from "@/lib/todo-widget";
import { useI18n } from "@/hooks/useI18n";
import { useAgentSession } from "@/hooks/useAgentSession";
import { useChatScrollFollow } from "@/hooks/useChatScrollFollow";
import { DetachedSubagentStatusPanel } from "./DetachedSubagentStatusPanel";
import { useAudio } from "@/hooks/useAudio";
import type { CompletionNotificationController } from "@/hooks/useCompletionNotification";
import { useCompletionEffects } from "@/hooks/useCompletionEffects";
import notificationStyles from "./CompletionNotificationPrompt.module.css";
import { useDragDrop } from "@/hooks/useDragDrop";
import { useIsMobile } from "@/hooks/useIsMobile";
import type { SessionStatsInfo } from "@/lib/pi-types";
import type { DebugClientSession } from "@/lib/debug-types";
import type { AppUpdateResponse } from "@/lib/api-types";
import { selectPendingNewSession, type PendingNewSessionControl, type PendingNewSessionEvent } from "@/lib/pending-new-session";
import type { ShadowSessionControl } from "@/lib/shadow-session-control";
import type { SessionListRefreshRequest } from "@/lib/session-list-refresh-coordinator";
import { findChatScrollAnchor, findChatScrollRestoreTarget, type ChatReadingPosition } from "@/lib/chat-scroll-position";
import type { SettingsSection } from "@/lib/settings-navigation";
import { getTranscriptNotices, summarizeCacheMisses } from "@/lib/transcript-notices";
import type { TranscriptNotice } from "@/lib/transcript-notices";
import { TranscriptNoticeLines } from "@/components/TranscriptNotices";
import { ProcessDetailsGroup } from "./ProcessDetailsGroup";
import { AssistantMessageStatus } from "./AssistantMessageStatus";
import { collectProcessTimelineSteps, type ProcessToolStep } from "@/lib/process-tool-summary";
import {
  captureScrollDistance,
  getNextVisibleCount,
  isScrollAtTail,
  getVisibleRenderWindow,
  restoreScrollTop,
  VISIBLE_PAGE_SIZE,
} from "@/lib/chat-lazy-load";
import { buildMessageRenderGroups, buildRecentItemWindow, type MessageRenderGroup } from "@/lib/message-render-groups";
import { withTodoWidget } from "@/lib/todo-widget";
import type { ToolEntry } from "@/lib/tool-presets";
import { extractTurnWrittenFiles, type WrittenFile } from "@/lib/turn-written-files";
import { stabilizeCompletedToolResults } from "@/lib/stable-tool-results";
import { getFinalAnswerViews, keepWrittenFiles, type FinalAnswerViews } from "@/lib/turn-views";
import { getFileName } from "@/lib/file-paths";
import { NoticeShelf } from "./NoticeShelf";
import { buildQuotedSelection } from "@/lib/quoted-selection";
import { phaseHint, phaseLabel } from "@/lib/chat-phase-label";
import { errorMessage } from "@/lib/errors";

const MAX_MOUNTED_HISTORY_GROUPS = 160;

interface Props {
  navigationKey: number;
  isNavigationActive: (key: number) => boolean;
  session: SessionInfo | null;
  /** 移动端顶栏「大纲」按钮打开的底部抽屉（桌面轨道不经过这里）。 */
  mobileOutline?: { open: boolean; onClose: () => void };
  /** 移动端顶栏槽位：复用当前聊天的工作区状态，避免创建第二套轮询。 */
  mobileWorkspaceTarget?: HTMLElement | null;
  searchTarget?: { sessionId: string; entryId: string; blockIndex?: number } | null;
  onSearchTargetHandled?: (target: { sessionId: string; entryId: string }) => void;
  initialScrollPosition?: ChatReadingPosition | null;
  onScrollPositionChange?: (sessionId: string, position: ChatReadingPosition) => void;
  newSessionCwd: string | null;
  newSessionWorktrees: WorktreeInfo[];
  pendingNewSessionControl: PendingNewSessionControl;
  onPendingNewSessionEvent: (cwd: string, event: PendingNewSessionEvent) => void;
  notificationController: CompletionNotificationController;
  onAgentEnd?: () => void;
  onSessionEnded?: (sessionId: string) => void;
  onSessionCreated?: (session: SessionInfo, options?: { preserveDraft?: boolean }) => void;
  onSessionCreatedInBackground?: (session: SessionInfo) => void;
  onSessionListRefresh?: (request: SessionListRefreshRequest) => void;
  onSessionForked?: (newSessionId: string, session?: SessionInfo) => void;
  /** A subagent's or side chat's tab beside the main chat: the page's global shortcuts stay with the main chat. */
  panel?: boolean;
  modelsRefreshKey?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void, locked: boolean) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSystemPromptLoaderChange?: (loader: (() => Promise<void>) | null) => void;
  onToolsLoaderChange?: (loader: (() => Promise<ToolEntry[]>) | null) => void;
  /** 顶栏「刷新」用的会话重读：resolve 时回答整页是否真的重读过（顶栏据此决定要不要显示完成对勾）。 */
  onSessionRefreshChange?: (refresh: (() => Promise<boolean>) | null) => void;
  onShadowMindControlChange?: (control: ShadowSessionControl) => void;
  /** Registers the debug panel's read-only reader of this chat's stream and lease. */
  onDebugSnapshotReaderChange?: (reader: (() => DebugClientSession) | null) => void;
  onSessionStatsChange?: (stats: SessionStatsInfo | null) => void;
  onSessionStatsPanelOpen?: () => void;
  /** Opens Settings on a section: a bare `/mcp` that pi's built-in MCP extension owns opens Settings › MCP. */
  onOpenSettings?: (section: SettingsSection) => void;
  onContextUsageChange?: (usage: { percent: number | null; contextWindow: number; tokens: number | null } | null) => void;
  onOpenFile?: (filePath: string, target?: FileLinkTarget | number) => void;
  onNewSessionCwdChange?: (cwd: string) => void;
  onFilesUploaded?: () => void;
  onOpenSubagent?: (sessionId: string, label: string) => void;
  /** Opens a dev server's preview or output in the right panel. */
  onOpenServerPreview?: (serverId: string, label: string) => void;
  /** 顶层工具调用结束，用于运行期间刷新文件树。 */
  onToolEnd?: (toolName: string) => void;
  /** A side chat was forked from this chat: open its tab. */
  onSideSession?: (session: SessionInfo, prompt: string | null) => void;
  quoteSelectionEnabled?: boolean;
  initialPrompt?: string;
  onInitialPromptConsumed?: (sessionId: string, prompt: string) => void;
  /** 当前项目的完整 worktree 快照（用于右上角工作区浮卡与输入框毛玻璃胶囊）。 */
  worktreeState?: WorktreeState | null;
  onCreateWorktree?: (branch: string) => Promise<WorktreeInfo>;
  /** 在已有会话中点击其他 Worktree 确认后，于目标目录开启空白新会话。 */
  onOpenNewSessionInWorktree?: (cwd: string) => void;
  /** 在右侧 FileViewer 中以 Diff 模式打开变更文件。 */
  onOpenFileDiff?: (filePath: string, fileName: string) => void;
  /** 当前会话家族的子代理与侧聊，用于工作区浮卡展示。 */
  hudSubagents?: WorkspaceHudSubagentItem[];
  onGitBranchChanged?: () => void;
  /** 团队普通成员等会话完成后不发 pi-web 通知/提示音。 */
  suppressCompletionNotifications?: boolean;
}

const CHAT_MINIMAP_WIDTH = 36;
const CHAT_COLUMN_PADDING = 16;
const CHAT_MINIMAP_LEFT_PADDING = CHAT_COLUMN_PADDING + CHAT_MINIMAP_WIDTH;

const APP_UPDATE_CACHE_TTL_MS = 5 * 60_000;
let cachedAppUpdate: { value: AppUpdateResponse | null; fetchedAt: number } | null = null;
let inflightAppUpdate: Promise<AppUpdateResponse | null> | null = null;

function readCachedAppUpdate(): Promise<AppUpdateResponse | null> {
  if (cachedAppUpdate && Date.now() - cachedAppUpdate.fetchedAt < APP_UPDATE_CACHE_TTL_MS) {
    return Promise.resolve(cachedAppUpdate.value);
  }
  if (!inflightAppUpdate) {
    inflightAppUpdate = fetch("/api/app-update")
      .then(async (response) => response.ok ? response.json() as Promise<AppUpdateResponse> : null)
      .then((result) => {
        cachedAppUpdate = { value: result, fetchedAt: Date.now() };
        return result;
      })
      .catch(() => null)
      .finally(() => {
        inflightAppUpdate = null;
      });
  }
  return inflightAppUpdate;
}

function NewSessionUpdateLink({ label }: { label: (version: string) => string }) {
  const [update, setUpdate] = useState<AppUpdateResponse | null>(() => {
    if (cachedAppUpdate && Date.now() - cachedAppUpdate.fetchedAt < APP_UPDATE_CACHE_TTL_MS) {
      const value = cachedAppUpdate.value;
      return value?.updateAvailable && value.latestVersion && value.releaseUrl ? value : null;
    }
    return null;
  });

  useEffect(() => {
    let cancelled = false;
    void readCachedAppUpdate().then((result) => {
      if (cancelled) return;
      if (result?.updateAvailable && result.latestVersion && result.releaseUrl) setUpdate(result);
    });
    return () => { cancelled = true; };
  }, []);

  if (!update) return null;
  const accessibleLabel = label(update.latestVersion);
  return (
    <a
      href={update.releaseUrl}
      target="_blank"
      rel="noopener noreferrer"
      title={accessibleLabel}
      aria-label={accessibleLabel}
      style={{ display: "inline-flex", alignItems: "center", alignSelf: "center", gap: 3, minHeight: 32, minWidth: 0, padding: "0 4px", borderRadius: 5, color: "var(--accent)", fontSize: 12, fontWeight: 600, lineHeight: 1.2, textDecoration: "none", whiteSpace: "nowrap" }}
    >
      <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>v{update.latestVersion}</span>
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 17 17 7" /><path d="M7 7h10v10" /></svg>
    </a>
  );
}

/** 与服务端大纲 / minimap 共用同一条「最终回答」判断（lib/message-display.ts）。 */
function hasFinalAssistantAnswer(message: AgentMessage): boolean {
  return message.role === "assistant" && hasAssistantFinalAnswer(message as AssistantMessage);
}

function findFinalAssistantIndex(messages: AgentMessage[], userIdx: number, endIdx: number): number {
  for (let candidateIdx = endIdx - 1; candidateIdx > userIdx; candidateIdx--) {
    if (hasFinalAssistantAnswer(messages[candidateIdx])) return candidateIdx;
  }
  for (let candidateIdx = endIdx - 1; candidateIdx > userIdx; candidateIdx--) {
    if (messages[candidateIdx]?.role === "assistant") return candidateIdx;
  }
  return -1;
}

function getUserInputText(message: AgentMessage): string | null {
  if (message.role !== "user") return null;
  if (typeof message.content === "string") {
    const text = message.content.trim();
    return text.length > 0 ? text : null;
  }
  const text = message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
  return text.length > 0 ? text : null;
}

/**
 * 已结束的活动工具结果子集，引用按内容稳定（lib/stable-tool-results.ts）。
 * 缓存写在 ref 里：它是纯粹由 `active` 推出的值，不参与渲染输出，
 * 每次拿到同样的内容就返回同一个 Map。
 */
function useCompletedToolResults(activeToolResults: ReadonlyMap<string, ToolResultMessage>): Map<string, ToolResultMessage> {
  const previousRef = useRef<Map<string, ToolResultMessage> | undefined>(undefined);
  const next = stabilizeCompletedToolResults(activeToolResults, previousRef.current);
  previousRef.current = next;
  return next;
}

/** 运行中的那一轮在折叠行下面露出几条最新的思考/工具（与末尾流式回复共用）。 */
const LIVE_PROCESS_ITEM_LIMIT = 3;


export const ChatWindow = memo(function ChatWindow({ panel = false, onSideSession, onDebugSnapshotReaderChange, navigationKey, isNavigationActive, session, mobileOutline, mobileWorkspaceTarget, searchTarget, onSearchTargetHandled, initialScrollPosition, onScrollPositionChange, newSessionCwd, newSessionWorktrees, pendingNewSessionControl, onPendingNewSessionEvent, notificationController, onAgentEnd, onSessionEnded, onSessionCreated, onSessionCreatedInBackground, onSessionListRefresh, onSessionForked, modelsRefreshKey, chatInputRef, onBranchDataChange, onSystemPromptChange, onSystemPromptLoaderChange, onToolsLoaderChange, onSessionRefreshChange, onShadowMindControlChange, onSessionStatsChange, onSessionStatsPanelOpen, onOpenSettings, onContextUsageChange, onOpenFile, onFilesUploaded, onOpenSubagent, onOpenServerPreview, onToolEnd, onNewSessionCwdChange, quoteSelectionEnabled = false, initialPrompt, onInitialPromptConsumed, worktreeState, onCreateWorktree, onOpenNewSessionInWorktree, onOpenFileDiff, hudSubagents, onGitBranchChanged, suppressCompletionNotifications = false }: Props) {
  const [gitRefreshTick, setGitRefreshTick] = useState(0);
  const activityRefreshRef = useRef<(toolName: string) => void>(() => {});
  const [hiddenArtifactIds, setHiddenArtifactIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingWorktreeConfirm, setPendingWorktreeConfirm] = useState<WorktreeInfo | null>(null);
  // 收起的 ask（按 ask id 记）。放在这里而不是浮层里：首屏加载结束时浮层会重新挂载，
  // 自己的 state 会复位，用户刚收起的问卷就会又弹开。
  const [collapsedAskId, setCollapsedAskId] = useState<string | null>(null);
  const handleChatToolEnd = useCallback((toolName: string) => {
    setGitRefreshTick((n) => n + 1);
    activityRefreshRef.current(toolName);
    onToolEnd?.(toolName);
  }, [onToolEnd]);
  const { t } = useI18n();
  const { soundEnabled, onSoundToggle, playDoneSound, unlockAudio, holdAudio } = useAudio();
  const {
    notificationEnabled, notificationPermission, showNotificationPrompt,
    onNotificationToggle, dismissNotificationPrompt, notifySession,
  } = notificationController;
  const isMobile = useIsMobile();
  // 与 useAgentSession 共用同一个纯选择器，避免 UI 自己解释状态机。
  const pendingNewSessionView = selectPendingNewSession(pendingNewSessionControl);
  // 控制类 UI（顶部 Shadow 开关）的授权身份；与"挂载时接管哪个 runtime"是两件事，
  // 后者由 useAgentSession 用 transportSessionId 处理。
  const controlSessionId = pendingNewSessionView.runtimeSessionId;
  const initialScrollPositionRef = useRef(searchTarget ? null : initialScrollPosition ?? null);
  const [pendingScrollRestore, setPendingScrollRestore] = useState<Extract<ChatReadingPosition, { atBottom: false }> | null>(() => {
    const position = initialScrollPositionRef.current;
    return position && !position.atBottom ? position : null;
  });
  const [restoreAnchorReadyFor, setRestoreAnchorReadyFor] = useState<Extract<ChatReadingPosition, { atBottom: false }> | null>(null);


  const {
    loading, error, sendError, activeLeafId, messages, entryIds, branchTailEntryIds, messageKeys, liveUserEntryIds, historyCursor, streamingStore, hasEarlierMessages, loadingEarlierMessages, earlierPageFailed, earlierTurnCount,
    agentRunning, bashRunning, pendingBash, modelState, modelActions, missingCwd, canForkMissingCwd, isModelScopeActive, allModelList, loadAllModels, toolPreset, customToolNames, activeToolNames, pinnedToolNames, toolSelectionKnown, toolSelectionPending, refreshTools,
    retryInfo, contextUsage, shadowMindEnabled, shadowMindAvailable, shadowMindTogglePending, forkingEntryId,
    isCompacting, compactError, compactResult, sessionStats,
    slashCommands, slashCommandsLoading, queuedMessages,
    notices, setNoticeExpanded, extensionDialog, extensionCustomUi, askQuestionnaire, submitAskQuestionnaire, cancelAskQuestionnaire, extensionStatuses, extensionWidgets, detachedSubagentStatuses, todos, respondToExtensionUi, sendExtensionCustomInput, armCustomAnswer,
    agentPhase, completion, runningCommands,
    isNew, creationSettingsLocked, scrollPositionRequest,
    activeToolResults, toolClocks, editEntryId, handleEditContent, cancelEdit, addNotice,
    sessionIdRef,
    handleSend, handleAbort, startSideChat, handleFork, forkIntoCwd, handleNavigate, loadEarlierMessages, retryEarlierMessages, loadUntilEntryId,
    handleCompact, handleQueuedSubmit, handleAbortCompaction, dismissCompactError,
    handleRecallQueue, blockedRecall, handleRecallBlockedQueue,
    externalWriteBlocked, recalledPending, recallError, handleRetryBlockedLoad, refreshSession,
    handleBuiltinSlashCommand,
    handleShadowMindToggle, handleToolPresetChange, loadSlashCommands, requestArgumentCompletions,
  } = useAgentSession({
    navigationKey, isNavigationActive, session, newSessionCwd, pendingNewSessionControl, onPendingNewSessionEvent, onSessionCreated, onSessionCreatedInBackground, onSessionListRefresh, onSessionForked, onSessionEnded, onToolEnd: handleChatToolEnd,
    onSideSession, onDebugSnapshotReaderChange, t, modelsRefreshKey, chatInputRef, onBranchDataChange, onSystemPromptChange, onSystemPromptLoaderChange, onToolsLoaderChange, onSessionStatsPanelOpen, onOpenSettings,
  });
  const isStreaming = useStreamingSelector(streamingStore, selectIsStreaming);
  const hasStreamingContent = useStreamingSelector(streamingStore, selectHasStreamingContent);
  const getStreamingMessage = useCallback(() => streamingStore.getState().streamingMessage, [streamingStore]);
  const displayExtensionWidgets = useMemo(
    () => withTodoWidget(extensionWidgets, todos),
    [extensionWidgets, todos],
  );
  const {
    initialScrollSettled,
    isFollowing: isFollowingLatest,
    isNearBottom: isNearBottomLatest,
    lastRenderedMessageRef,
    lastUserMsgRef,
    pauseFollowing,
    scrollContainerRef,
    scrollToElement,
    scrollToLatest,
  } = useChatScrollFollow({
    agentRunning,
    isStreaming,
    loading,
    messageCount: messages.length,
    positionRequest: scrollPositionRequest,
    deferInitialScroll: Boolean(pendingScrollRestore),
  });
  useEffect(() => {
    const scopeKey = session?.id ?? (newSessionCwd ? `new:${newSessionCwd}` : null);
    if (!scopeKey) return;
    onShadowMindControlChange?.({
      scopeKey,
      sessionId: session?.id ?? controlSessionId,
      enabled: shadowMindEnabled,
      pending: shadowMindTogglePending,
      available: shadowMindAvailable,
      onToggle: handleShadowMindToggle,
    });
  }, [controlSessionId, handleShadowMindToggle, newSessionCwd, onShadowMindControlChange, session, shadowMindAvailable, shadowMindEnabled, shadowMindTogglePending]);
  const notificationTitle = compactNotificationText(
    session?.name || (session?.firstMessage !== "(no messages)" && session?.firstMessage) || t("i18n.newSession"),
    NOTIFICATION_TITLE_CHARS,
  );
  const notificationPreview = getAssistantNotificationPreview(messages);
  // Subagent runs, side chats, and non-leader team members finish silently: they owe no sound or notification.
  const completionNotificationsEnabled = !isHiddenRelation(session?.relation) && !suppressCompletionNotifications;
  useCompletionEffects({
    completion,
    soundEnabled,
    playDoneSound,
    notifySession,
    title: notificationTitle || t("i18n.newSession"),
    body: notificationPreview || t("chat.notificationDoneBody"),
    folderName: getFileName(session?.cwd ?? newSessionCwd ?? "") || undefined,
    onComplete: onAgentEnd,
    enabled: completionNotificationsEnabled,
  });
  const sessionBusy = agentRunning || bashRunning;
  // 运行期间保持提示音的 AudioContext 运行：手机锁屏时被挂起的 context 无法再启动（#1157）。
  useEffect(() => {
    if (!agentRunning) return;
    return holdAudio();
  }, [agentRunning, holdAudio]);
  // The folder picker of the missing-folder banner's Fork, and its refusal.
  const [forkPickerOpen, setForkPickerOpen] = useState(false);
  const [forkPickerBusy, setForkPickerBusy] = useState(false);
  const [forkPickerError, setForkPickerError] = useState<string | null>(null);
  const openForkPicker = useCallback(() => {
    setForkPickerError(null);
    setForkPickerOpen(true);
  }, []);
  const handleForkPick = useCallback(async (cwd: string) => {
    setForkPickerError(null);
    setForkPickerBusy(true);
    const error = await forkIntoCwd(cwd);
    setForkPickerBusy(false);
    if (error) setForkPickerError(error);
    else setForkPickerOpen(false);
  }, [forkIntoCwd]);

  const [quotedSelection, setQuotedSelection] = useState<{
    text: string;
    top: number;
    left: number;
  } | null>(null);
  const [quoteInputOpen, setQuoteInputOpen] = useState(false);
  const [quoteSubmitting, setQuoteSubmitting] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const quotePopoverRef = useRef<HTMLDivElement | null>(null);
  const quoteChatInputRef = useRef<ChatInputHandle | null>(null);
  const closeQuotedSelection = useCallback(() => {
    setQuotedSelection(null);
    setQuoteInputOpen(false);
    setQuoteError(null);
  }, []);

  useEffect(() => {
    if (!quoteSelectionEnabled) closeQuotedSelection();
  }, [closeQuotedSelection, quoteSelectionEnabled]);

  const captureQuotedSelection = useCallback(() => {
    if (!quoteSelectionEnabled || quoteInputOpen) return;
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    const root = messageContentRef.current;
    if (!selection || selection.isCollapsed || !range || !root || !range.intersectsNode(root)) {
      setQuotedSelection(null);
      return;
    }
    // 将跨出消息列边界的选区裁剪到消息列内部，避免拖到输入框或空白处时整次选区作废或带入外部文本。
    const clipped = range.cloneRange();
    if (!root.contains(clipped.startContainer)) {
      clipped.setStart(root, 0);
    }
    if (!root.contains(clipped.endContainer)) {
      clipped.setEnd(root, root.childNodes.length);
    }
    const text = clipped.toString().trim();
    if (!text) {
      setQuotedSelection(null);
      return;
    }
    const rawRect = clipped.getBoundingClientRect();
    const rect = rawRect.width === 0 && rawRect.height === 0
      ? (clipped.getClientRects()[0] ?? rawRect)
      : rawRect;
    setQuotedSelection({
      text,
      top: Math.min(window.innerHeight - 44, rect.bottom + 8),
      left: Math.max(64, Math.min(window.innerWidth - 64, rect.left + rect.width / 2)),
    });
  }, [quoteInputOpen, quoteSelectionEnabled]);

  useEffect(() => {
    if (!quoteSelectionEnabled) return;
    const onPointerUp = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && quotePopoverRef.current?.contains(target)) return;
      captureQuotedSelection();
    };
    const onSelectionChange = () => {
      if (quoteInputOpen) return;
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) {
        setQuotedSelection(null);
      }
    };
    document.addEventListener("pointerup", onPointerUp, true);
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      document.removeEventListener("pointerup", onPointerUp, true);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [captureQuotedSelection, quoteInputOpen, quoteSelectionEnabled]);

  useEffect(() => {
    if (!quoteInputOpen || !quotedSelection) return;
    quoteChatInputRef.current?.insertIfEmpty(buildQuotedSelection(quotedSelection.text));
  }, [quoteInputOpen, quotedSelection]);

  useLayoutEffect(() => {
    const popover = quotePopoverRef.current;
    if (!popover || !quotedSelection) return;
    const viewport = window.visualViewport;
    const position = () => {
      const rect = popover.getBoundingClientRect();
      const top = viewport?.offsetTop ?? 0;
      const left = viewport?.offsetLeft ?? 0;
      popover.style.top = `${Math.max(top + 8, Math.min(quotedSelection.top, top + (viewport?.height ?? window.innerHeight) - rect.height - 8))}px`;
      popover.style.left = `${Math.max(left + 8, Math.min(quotedSelection.left - rect.width / 2, left + (viewport?.width ?? window.innerWidth) - rect.width - 8))}px`;
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(popover);
    window.addEventListener("resize", position);
    viewport?.addEventListener("resize", position);
    viewport?.addEventListener("scroll", position);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      viewport?.removeEventListener("resize", position);
      viewport?.removeEventListener("scroll", position);
    };
  }, [quoteError, quoteInputOpen, quotedSelection]);

  useEffect(() => {
    if (!quotedSelection) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!quoteInputOpen && !quotePopoverRef.current?.contains(event.target as Node)) closeQuotedSelection();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (!quoteSubmitting) closeQuotedSelection();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [closeQuotedSelection, quotedSelection, quoteInputOpen, quoteSubmitting]);

  const quoteSelectionHere = useCallback(() => {
    if (!quotedSelection) return;
    chatInputRef?.current?.insertQuote(buildQuotedSelection(quotedSelection.text));
    closeQuotedSelection();
  }, [chatInputRef, closeQuotedSelection, quotedSelection]);

  const askSelectionInSideChat = useCallback(async (prompt: string) => {
    if (quoteSubmitting || !prompt.trim() || !quotedSelection) return;
    setQuoteSubmitting(true);
    setQuoteError(null);
    unlockAudio();
    try {
      const refusal = await startSideChat(prompt, quotedSelection.text);
      if (!refusal) {
        closeQuotedSelection();
        return;
      }
      quoteChatInputRef.current?.prependDraft({ value: prompt, images: [] });
      setQuoteError(refusal);
    } catch (error) {
      quoteChatInputRef.current?.prependDraft({ value: prompt, images: [] });
      setQuoteError(errorMessage(error));
    } finally {
      setQuoteSubmitting(false);
    }
  }, [quotedSelection, quoteSubmitting, closeQuotedSelection, startSideChat, unlockAudio]);

  // The composer's Side chat button: its draft goes back on a refusal, as a failed send's does.
  const askInSideChat = useCallback(async (message: string) => {
    let refusal: string | null;
    try {
      refusal = await startSideChat(message);
    } catch (error) {
      refusal = errorMessage(error);
    }
    if (!refusal) return;
    chatInputRef?.current?.prependDraft({ value: message, images: [] });
    addNotice({ type: "error", message: refusal });
  }, [addNotice, chatInputRef, startSideChat]);

  const initialPromptAttemptRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // One sound when a dialog appears with none on screen. A dialog queued behind
  // another one surfaces the moment the user answers that one, so it stays quiet.
  useEffect(() => {
    const targetSessionId = session?.id;
    if (loading || error || !initialPrompt || !targetSessionId || initialPromptAttemptRef.current === initialPrompt) return;
    initialPromptAttemptRef.current = initialPrompt;
    void (async () => {
      let sent = false;
      try {
        sent = await handleSend(initialPrompt);
      } catch (sendError) {
        console.error("发送引用分支的首条问题失败", sendError);
      }
      if (!mountedRef.current) return;
      // 发送前失败时把问题交还输入框，避免引用内容随自动发送状态一起丢失。
      if (!sent) {
        const input = chatInputRef?.current;
        if (!input) return;
        input.prependText(initialPrompt);
      }
      onInitialPromptConsumed?.(targetSessionId, initialPrompt);
    })();
  }, [chatInputRef, error, handleSend, initialPrompt, loading, onInitialPromptConsumed, session?.id]);

  // Register the abort handler for the global Esc shortcut
  useEffect(() => {
    if (!panel) registerAbortHandler(sessionBusy ? handleAbort : null);
  }, [panel, sessionBusy, handleAbort]);

  // --- Lazy-load historical messages ---
  // Only render the last N messages initially. When the user scrolls to the
  // top, load another page while keeping the scroll position stable.
  const renderWindowKey = session?.id ?? `new:${newSessionCwd ?? "none"}`;
  const [renderWindow, setRenderWindow] = useState({ key: renderWindowKey, count: VISIBLE_PAGE_SIZE, offset: 0 });
  /**
   * 顶栏的「刷新」= 真重开：读取由 `refreshSession` 完成，这里只补它够不到的一层——
   * 把历史窗口收回默认页数，让挂载的节点按新快照重建；否则翻出来的几百条会继续挂在
   * 旧窗口里，看起来还是只补了尾部。切走再回来是重新挂载，这个窗口天然从默认值开始。
   * 只有真的重开了整页才收回（运行中那次只补读，缩窗口会把正在看的位置甩回末尾）。
   * 是否重开过要原样交回顶栏：它是唯一能判断「该不该显示完成对勾」的依据。
   */
  const refreshSessionView = useCallback(async (): Promise<boolean> => {
    const reloaded = await refreshSession();
    if (reloaded) setRenderWindow({ key: renderWindowKey, count: VISIBLE_PAGE_SIZE, offset: 0 });
    return reloaded;
  }, [refreshSession, renderWindowKey]);
  // 这条读取要登记到 ChatWindow 之外：卸载时收回，别让顶栏按钮点到旧实例。
  useEffect(() => {
    onSessionRefreshChange?.(refreshSessionView);
    return () => onSessionRefreshChange?.(null);
  }, [onSessionRefreshChange, refreshSessionView]);
  // key 不匹配时当前 render 立即回落到 50，避免 effect 执行前先挂载上一会话的数百节点。
  const visibleCount = renderWindow.key === renderWindowKey ? renderWindow.count : VISIBLE_PAGE_SIZE;
  // 用 state 而不是 ref：哨兵可能在其他依赖都不变时出现（结束的回合重新分组成更多行），
  // 此时也必须挂上 observer（#896）。
  const [sentinel, setSentinel] = useState<HTMLDivElement | null>(null);
  const endSentinelRef = useRef<HTMLDivElement>(null);
  const historyGroupWindowRef = useRef({ start: 0, end: 0, total: 0, entryGroups: new Map<string, number>() });
  const messageContentRef = useRef<HTMLDivElement | null>(null);
  // The transcript's rows, each a direct child: the scroll position is kept by
  // one of them, and rows far off screen skip layout (useSkipOffscreenRows).
  const transcriptRowsRef = useRef<HTMLElement | null>(null);
  const attachTranscriptRows = useSkipOffscreenRows(transcriptRowsRef);
  const prevScrollDistanceRef = useRef<number | null>(null);
  const [searchLoading, setSearchLoading] = useState(false);
  const searchTargetRef = useRef(searchTarget);
  searchTargetRef.current = searchTarget;
  const searchBranchAttemptRef = useRef<Props["searchTarget"]>(null);
  const restoreLoadPositionRef = useRef<Extract<ChatReadingPosition, { atBottom: false }> | null>(null);
  const pendingScrollRestoreRef = useRef(pendingScrollRestore);
  const historyCursorRef = useRef(historyCursor);
  pendingScrollRestoreRef.current = pendingScrollRestore;
  historyCursorRef.current = historyCursor;
  const [pendingSearchScroll, setPendingSearchScroll] = useState<Props["searchTarget"]>(null);
  // 每次大纲定位都保留新的请求身份，同一条记录收起后仍可再次定位。
  const [revealedTaskTarget, setRevealedTaskTarget] = useState<{ entryId: string } | null>(null);
  // 卸载时读的是这两个值，不能读挂载那一帧的闭包：`sessionKey` 是导航计数器，
  // pending 新会话转正时并不自增，闭包里的 `session?.id` 会永远是 undefined，
  // 那个会话切走时阅读位置就存不下来。会话 id 用 hook 里那份（它跟着创建更新）。
  const onScrollPositionChangeRef = useRef(onScrollPositionChange);
  onScrollPositionChangeRef.current = onScrollPositionChange;

  useLayoutEffect(() => () => {
    const sessionId = sessionIdRef.current;
    const onScrollPositionChange = onScrollPositionChangeRef.current;
    const container = scrollContainerRef.current;
    // 消息行位于独立的离屏渲染容器内，外层 content 还包含分页哨兵，不能按它的直接子节点取锚点。
    const content = transcriptRowsRef.current;
    if (!sessionId || !onScrollPositionChange || !container || !content || pendingScrollRestoreRef.current) return;
    // 旧历史虚拟窗口的 DOM 底部不等于整段会话末尾，不能覆盖阅读锚点。
    const renderWindowAtTail = historyGroupWindowRef.current.end >= historyGroupWindowRef.current.total;
    if (renderWindowAtTail && isScrollAtTail(container.scrollTop, container.clientHeight, container.scrollHeight)) {
      onScrollPositionChange(sessionId, { atBottom: true });
      return;
    }
    const viewportTop = container.getBoundingClientRect().top;
    const candidates = Array.from(content.children).flatMap((element) => {
      if (!(element instanceof HTMLElement) || !element.dataset.entryId || element.offsetHeight === 0) return [];
      const rect = element.getBoundingClientRect();
      return [{ entryId: element.dataset.entryId, part: element.dataset.scrollPart, top: rect.top, bottom: rect.bottom }];
    });
    const anchor = findChatScrollAnchor(candidates, viewportTop);
    if (!anchor) return;
    onScrollPositionChange(sessionId, {
      atBottom: false,
      ...anchor,
      oldestEntryId: historyCursorRef.current,
    });
  }, [scrollContainerRef, sessionIdRef]);

  useEffect(() => {
    if (searchTarget) {
      setPendingScrollRestore(null);
      setRestoreAnchorReadyFor(null);
      restoreLoadPositionRef.current = null;
    }
  }, [searchTarget]);

  const previousLeafIdRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (loading) return;
    // 首次 context hydration 只建立基线；只有后续分支切换才取消旧分支的阅读位置恢复。
    if (previousLeafIdRef.current === undefined) {
      previousLeafIdRef.current = activeLeafId;
      return;
    }
    if (previousLeafIdRef.current === activeLeafId) return;
    previousLeafIdRef.current = activeLeafId;
    setPendingScrollRestore(null);
    setRestoreAnchorReadyFor(null);
    restoreLoadPositionRef.current = null;
  }, [activeLeafId, loading]);

  const handledEntryScrollGenerationRef = useRef(0);
  useEffect(() => {
    const request = scrollPositionRequest;
    if (loading || !request || typeof request.position !== "object"
      || request.generation <= handledEntryScrollGenerationRef.current) return;
    handledEntryScrollGenerationRef.current = request.generation;
    // 复用阅读锚点恢复：先挂载卡片，再在当前聊天区域中定位，并暂停末尾跟随。
    prevScrollDistanceRef.current = null;
    setRestoreAnchorReadyFor(null);
    setPendingScrollRestore({
      atBottom: false,
      anchorEntryId: request.position.entryId,
      anchorOffset: 16,
      oldestEntryId: historyCursor,
    });
  }, [historyCursor, loading, scrollPositionRequest]);

  useEffect(() => {
    const position = pendingScrollRestore;
    if (!position || loading || searchTarget || loadingEarlierMessages || restoreLoadPositionRef.current === position) return;
    if (entryIds.includes(position.anchorEntryId)) {
      setRenderWindow({ key: renderWindowKey, count: MAX_MOUNTED_HISTORY_GROUPS, offset: 0 });
      setRestoreAnchorReadyFor(position);
      restoreLoadPositionRef.current = null;
      return;
    }
    if (!hasEarlierMessages) {
      scrollToLatest("instant");
      setPendingScrollRestore(null);
      setRestoreAnchorReadyFor(null);
      restoreLoadPositionRef.current = null;
      return;
    }
    restoreLoadPositionRef.current = position;
    void loadEarlierMessages().then((loaded) => {
      if (restoreLoadPositionRef.current !== position) return;
      if (!loaded) {
        scrollToLatest("instant");
        setPendingScrollRestore(null);
        setRestoreAnchorReadyFor(null);
      }
    }).finally(() => {
      if (restoreLoadPositionRef.current === position) restoreLoadPositionRef.current = null;
    });
  }, [entryIds, hasEarlierMessages, loadEarlierMessages, loading, loadingEarlierMessages, messages.length, pendingScrollRestore, renderWindowKey, scrollToLatest, searchTarget]);

  useLayoutEffect(() => {
    const position = pendingScrollRestore;
    const content = transcriptRowsRef.current;
    if (!position || !content || searchTarget || restoreAnchorReadyFor !== position) return;
    // 一条消息可能拆成多个并列正文节点，entryId 相同但折叠后的片段位置不同。
    const element = findChatScrollRestoreTarget(Array.from(content.children).flatMap((candidate) => (
      candidate instanceof HTMLElement && candidate.dataset.entryId
        ? [{ entryId: candidate.dataset.entryId, part: candidate.dataset.scrollPart, element: candidate }]
        : []
    )), position)?.element;
    if (element instanceof HTMLElement) {
      scrollToElement(element, position.anchorOffset);
      setPendingScrollRestore(null);
      setRestoreAnchorReadyFor(null);
      return;
    }
    scrollToLatest("instant");
    setPendingScrollRestore(null);
    setRestoreAnchorReadyFor(null);
  }, [entryIds, pendingScrollRestore, restoreAnchorReadyFor, scrollToElement, scrollToLatest, searchTarget, visibleCount]);

  useEffect(() => {
    if (!searchTarget || loading || searchLoading) return;
    if (entryIds.includes(searchTarget.entryId)) {
      const { entryGroups, total } = historyGroupWindowRef.current;
      const offset = windowOffsetForGroup(entryGroups.get(searchTarget.entryId), total, MAX_MOUNTED_HISTORY_GROUPS);
      setRenderWindow({ key: renderWindowKey, count: MAX_MOUNTED_HISTORY_GROUPS, offset });
      setPendingSearchScroll(searchTarget);
      return;
    }
    if (sessionBusy || isCompacting || loadingEarlierMessages) return;
    if (hasEarlierMessages) {
      setSearchLoading(true);
      void loadEarlierMessages().then((loaded) => {
        if (!loaded && searchTargetRef.current === searchTarget) onSearchTargetHandled?.(searchTarget);
      }).finally(() => setSearchLoading(false));
      return;
    }
    if (session?.relation?.kind !== "side" || searchBranchAttemptRef.current === searchTarget) {
      onSearchTargetHandled?.(searchTarget);
      return;
    }
    // 搜索会返回侧聊旧分支的命中。沿活动分支翻到头后，切到目标所在的分支再定位。
    searchBranchAttemptRef.current = searchTarget;
    setSearchLoading(true);
    void handleNavigate(searchTarget.entryId).then((loaded) => {
      if (!loaded && searchTargetRef.current === searchTarget) onSearchTargetHandled?.(searchTarget);
    }).finally(() => setSearchLoading(false));
  }, [entryIds, handleNavigate, hasEarlierMessages, isCompacting, loadEarlierMessages, loading, loadingEarlierMessages, onSearchTargetHandled, renderWindowKey, searchLoading, searchTarget, session?.relation?.kind, sessionBusy]);

  useEffect(() => {
    if (!pendingSearchScroll || pendingSearchScroll !== searchTarget) return;
    const frame = requestAnimationFrame(() => {
      const selector = `[data-entry-id="${CSS.escape(pendingSearchScroll.entryId)}"]`;
      const container = scrollContainerRef.current;
      const element = container?.querySelector<HTMLElement>(`${selector} [data-search-target]`)
        ?? container?.querySelector<HTMLElement>(selector);
      if (element) {
        element.scrollIntoView({ block: "start", behavior: "instant" });
        element.animate(
          [{ backgroundColor: "var(--bg-selected)" }, { backgroundColor: "transparent" }],
          { duration: 2500 },
        );
      }
      setPendingSearchScroll(null);
      onSearchTargetHandled?.(pendingSearchScroll);
    });
    return () => cancelAnimationFrame(frame);
  }, [onSearchTargetHandled, pendingSearchScroll, scrollContainerRef, searchTarget, visibleCount]);

  // IntersectionObserver on the sentinel div at the top of the message list.
  // When it becomes visible, load the next page of older messages.
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!sentinel || !container || pendingScrollRestore || !initialScrollSettled) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          // Save distance from top before prepending to restore scroll later
          prevScrollDistanceRef.current = captureScrollDistance(container.scrollHeight, container.scrollTop);
          const groupWindow = historyGroupWindowRef.current;
          if (visibleCount < Math.min(messages.length, MAX_MOUNTED_HISTORY_GROUPS) && renderWindow.offset === 0) {
            setRenderWindow((current) => ({
              key: renderWindowKey,
              count: Math.min(MAX_MOUNTED_HISTORY_GROUPS, getNextVisibleCount(current.key === renderWindowKey ? current.count : VISIBLE_PAGE_SIZE)),
              offset: current.key === renderWindowKey ? current.offset : 0,
            }));
          } else if (groupWindow.start > 0) {
            prevScrollDistanceRef.current = captureScrollDistance(container.scrollHeight, container.scrollTop);
            setRenderWindow((current) => ({
              key: renderWindowKey,
              count: Math.min(MAX_MOUNTED_HISTORY_GROUPS, Math.max(current.count, VISIBLE_PAGE_SIZE)),
              offset: Math.min(groupWindow.total, (current.key === renderWindowKey ? current.offset : 0) + VISIBLE_PAGE_SIZE),
            }));
          } else if (hasEarlierMessages && !loadingEarlierMessages && !earlierPageFailed) {
            // 上一页超时/失败后不再自动重发同一个游标：哨兵还在视口里的话会变成一个死循环。
            void loadEarlierMessages();
          }
        }
      },
      { root: container, threshold: 0 }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [earlierPageFailed, hasEarlierMessages, initialScrollSettled, loadEarlierMessages, loadingEarlierMessages, messages.length, pendingScrollRestore, renderWindow.offset, renderWindowKey, scrollContainerRef, sentinel, visibleCount]);

  useEffect(() => {
    const sentinel = endSentinelRef.current;
    const container = scrollContainerRef.current;
    if (!sentinel || !container || renderWindow.offset <= 0) return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries[0]?.isIntersecting) return;
      setRenderWindow((current) => ({
        key: renderWindowKey,
        count: Math.min(MAX_MOUNTED_HISTORY_GROUPS, Math.max(current.count, VISIBLE_PAGE_SIZE)),
        offset: Math.max(0, current.offset - VISIBLE_PAGE_SIZE),
      }));
    }, { root: container, threshold: 0 });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [renderWindow.offset, renderWindowKey, scrollContainerRef]);

  // 前插历史（更多消息/更早虚拟窗口）后恢复滚动位置，避免视口跳动。
  // 用 layout effect 在绘制前完成恢复，否则浏览器会先画出一帧跳到顶部的画面（#2046）。
  useLayoutEffect(() => {
    if (prevScrollDistanceRef.current == null) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    container.scrollTop = restoreScrollTop(container.scrollHeight, prevScrollDistanceRef.current);
    prevScrollDistanceRef.current = null;
  }, [messages.length, renderWindow.offset, visibleCount, scrollContainerRef]);

  // 历史页还在加载时持续跟随读者自己的滚动，重新记录距底部距离：
  // 恢复时保住的是读者此刻正在看的位置，而不是哨兵出现时的那一行（#2046）。
  // 依赖哨兵（存在时恢复才可能挂起），这样容器渲染后监听必然已挂上。
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const track = () => {
      if (prevScrollDistanceRef.current === null) return;
      prevScrollDistanceRef.current = captureScrollDistance(container.scrollHeight, container.scrollTop);
    };
    container.addEventListener("scroll", track, { passive: true });
    return () => container.removeEventListener("scroll", track);
  }, [sentinel, scrollContainerRef, session?.id]);
  // Push session stats up to AppShell for the top bar.
  // Compare scalar fields to avoid loops from new object identity each render.
  const statsKey = sessionStats
    ? [
      sessionStats.sessionId,
      sessionStats.sessionFile ?? "",
      sessionStats.sessionName ?? "",
      sessionStats.userMessages,
      sessionStats.assistantMessages,
      sessionStats.toolCalls,
      sessionStats.toolResults,
      sessionStats.totalMessages,
      sessionStats.tokens.input,
      sessionStats.tokens.output,
      sessionStats.tokens.cacheRead,
      sessionStats.tokens.cacheWrite,
      sessionStats.tokens.total,
      sessionStats.cost ?? 0,
      // 压缩会重置吞吐口径，所以这两个数也必须进 key，否则顶栏读不到新值。
      sessionStats.throughput?.outputTokens ?? 0,
      sessionStats.throughput?.generationMs ?? 0,
    ].join("|")
    : null;
  const sessionStatsRef = useRef(sessionStats);
  sessionStatsRef.current = sessionStats;
  useEffect(() => {
    onSessionStatsChange?.(sessionStatsRef.current);
  }, [statsKey, onSessionStatsChange]);
  useEffect(() => () => { onSessionStatsChange?.(null); }, [onSessionStatsChange]);

  // Push context usage up to AppShell as well.
  const ctxKey = contextUsage
    ? `${contextUsage.percent ?? "null"}|${contextUsage.contextWindow}|${contextUsage.tokens ?? "null"}`
    : null;
  const contextUsageRef = useRef(contextUsage);
  contextUsageRef.current = contextUsage;
  useEffect(() => {
    onContextUsageChange?.(contextUsageRef.current);
  }, [ctxKey, onContextUsageChange]);
  useEffect(() => () => { onContextUsageChange?.(null); }, [onContextUsageChange]);

  // Images attach to the prompt. Every other file is copied into the system
  // Downloads folder (rename, never overwrite) and comes back as an absolute
  // @mention the agent can read from disk. The composer's attach button takes
  // the same path, and it no longer needs a session cwd, so it works on phones
  // and before the first project is chosen.
  const uploadDroppedItems = useCallback(async (dropped: readonly DroppedItem[]) => {
    const { items, failed } = await collectDroppedItems(dropped);
    for (const failure of failed) {
      addNotice({ type: "error", message: t("chat.dropFailed", { message: `${failure.name}: ${failure.error}` }) });
    }
    if (items.length === 0) return;
    addNotice({ type: "info", message: t("chat.dropUploading", { count: items.length }) });
    try {
      const directory = await resolveUploadTarget();
      const { status, data } = await uploadFiles(directory, items, "rename");
      if (status !== 200 && status !== 207) throw new Error(data.error ?? `HTTP ${status}`);
      const paths = data.paths ?? [];
      // 服务端给了绝对路径（重名时名字可能已经变成 "x (1).pdf"），带空格的加引号。
      const mentions = paths.map((filePath) => buildAtMentionText(filePath, false)).join("");
      if (mentions) chatInputRef?.current?.insertText(mentions);
      if (paths.length > 0) {
        addNotice({ type: "success", message: t("chat.dropUploaded", { count: paths.length }) });
        onFilesUploaded?.();
      }
      for (const failure of data.errors ?? []) {
        addNotice({ type: "error", message: t("chat.dropFailed", { message: `${failure.name}: ${failure.error}` }) });
      }
    } catch (uploadError) {
      addNotice({ type: "error", message: t("chat.dropFailed", { message: errorMessage(uploadError) }) });
    }
  }, [addNotice, chatInputRef, onFilesUploaded, t]);

  const onDrop = useCallback((items: DroppedItem[], session?: SessionReferenceTarget, mention?: string) => {
    // A dragged session row quotes it: it joins the composer as a chip and its
    // token is written when the message is sent (#1716).
    if (session) {
      chatInputRef?.current?.addSessionReference(session);
      return;
    }
    // A dragged explorer row: its @ mention, as the row's Mention button inserts it.
    if (mention) {
      chatInputRef?.current?.insertText(mention);
      return;
    }
    const { images, uploads } = splitDroppedItems(items);
    if (images.length > 0) chatInputRef?.current?.addImages(images);
    if (uploads.length > 0) void uploadDroppedItems(uploads);
  }, [chatInputRef, uploadDroppedItems]);

  const onAttachFiles = useCallback((files: File[]) => {
    onDrop(files.map((file) => ({ kind: "file", file })));
  }, [onDrop]);

  const { isDragOver, handleDragEnter, handleDragOver, handleDragLeave, handleDrop } = useDragDrop(onDrop);

  const messageCwd = session?.cwd ?? newSessionCwd ?? undefined;
  const turnAnchors = useMemo(() => getTurnAnchors(messages, { openTail: agentRunning || isStreaming }), [messages, agentRunning, isStreaming]);
  const taskSources = useMemo(() => taskReturnSources(messages), [messages]);

  /**
   * 大纲只有一份实现：桌面渲染右侧轨道，移动端把同一份浮层摊成底部抽屉。
   * `sheet` 传入时是抽屉形态；收起由大纲自己在跳转**完成**后触发（见 `finishNavigation`），
   * 这里不要在 `onNavigate` 里关——那会在分页/补测还没落地时把它卸载掉。
   */
  const renderMinimap = (extra: { variant?: "sheet"; onClose?: () => void }) => (
    <LazyChatMinimap
      sessionId={session?.id}
      leafId={activeLeafId}
      messages={messages}
      entryIds={entryIds}
      branchTailEntryIds={branchTailEntryIds}
      messageKeys={messageKeys}
      getStreamingMessage={getStreamingMessage}
      isStreaming={isStreaming}
      scrollContainer={scrollContainerRef}
      messageRefs={messageRefs}
      onNavigate={() => {
        // 主动跳转优先于尚未完成的历史补页位置恢复，避免把标题定位拉回旧位置。
        prevScrollDistanceRef.current = null;
        pauseFollowing();
      }}
      onRevealHistory={revealHistoryForMinimap}
      onLoadUntilEntry={loadUntilEntryId}
      turnsBefore={earlierTurnCount}
      turnAnchors={turnAnchors}
      {...extra}
    />
  );
  // 历史层：只随 messages 与回合锚点变化。工具流式输出期间 activeToolResults 每
  // 150ms 换一次引用，把它算进这里等于每帧重扫整个会话（含 extractTurnWrittenFiles 的
  // 路径解析），长会话里会持续占住主线程。
  const historicalRenderIndex = useMemo(() => {
    const toolResults = new Map<string, ToolResultMessage>();
    const visibleRefIndexByMessage = new Map<number, number>();
    const writtenFilesByFinalAssistant = new Map<number, WrittenFile[]>();
    let visibleCount = 0;
    let turnStarted = false;
    let turnContent: AssistantContentBlock[] = [];
    let turnLastAssistantIndex = -1;
    let turnFinalAnswerIndex = -1;
    let turnFinalAnswerContentLength = 0;

    const commitWrittenFilesForTurn = () => {
      const finalAssistantIndex = turnFinalAnswerIndex >= 0
        ? turnFinalAnswerIndex
        : turnLastAssistantIndex;
      if (finalAssistantIndex < 0) return;
      const contentLength = turnFinalAnswerIndex >= 0
        ? turnFinalAnswerContentLength
        : turnContent.length;
      const writtenFiles = extractTurnWrittenFiles(
        turnContent.slice(0, contentLength),
        toolResults,
        messageCwd,
      );
      if (writtenFiles.length > 0) {
        writtenFilesByFinalAssistant.set(finalAssistantIndex, writtenFiles);
      }
    };

    for (let index = 0; index < messages.length; index++) {
      const message = messages[index];
      if (turnAnchors[index]) {
        if (turnStarted) commitWrittenFilesForTurn();
        turnStarted = true;
        turnContent = [];
        turnLastAssistantIndex = -1;
        turnFinalAnswerIndex = -1;
        turnFinalAnswerContentLength = 0;
      } else if (turnStarted && message.role === "assistant") {
        if (Array.isArray(message.content)) turnContent.push(...message.content);
        turnLastAssistantIndex = index;
        if (hasFinalAssistantAnswer(message)) {
          turnFinalAnswerIndex = index;
          turnFinalAnswerContentLength = turnContent.length;
        }
      }
      if (message.role === "toolResult") {
        toolResults.set((message as ToolResultMessage).toolCallId, message as ToolResultMessage);
      }
      if (hasTurnRef(message, turnAnchors[index])) {
        visibleRefIndexByMessage.set(index, visibleCount++);
      }
    }
    if (turnStarted) commitWrittenFilesForTurn();

    return { toolResults, visibleRefIndexByMessage, visibleCount, writtenFilesByFinalAssistant };
  }, [messageCwd, messages, turnAnchors]);

  // 活动层：正在跑、尚未落盘的工具结果（通常只有一两条）。浅合并一次即可，
  // 不重新遍历消息，也不重算 writtenFiles。
  const effectiveToolResults = useMemo(() => {
    const historical = historicalRenderIndex.toolResults;
    if (activeToolResults.size === 0) return historical;
    const merged = new Map(historical);
    for (const [callId, result] of activeToolResults) merged.set(callId, result);
    return merged;
  }, [activeToolResults, historicalRenderIndex]);

  const messageRenderIndex = useMemo(
    () => (effectiveToolResults === historicalRenderIndex.toolResults
      ? historicalRenderIndex
      : { ...historicalRenderIndex, toolResults: effectiveToolResults }),
    [effectiveToolResults, historicalRenderIndex],
  );

  // 产物统计只认已经结束的结果：流式中间态（isPartial）没有可用的写入路径，
  // 却会让依赖每帧变一次。引用按内容稳定，流式期间产物列表与变更计数 0 重算。
  const completedActiveToolResults = useCompletedToolResults(activeToolResults);
  // 回合最终回答拆分出的副本按原消息缓存，消息对象本身不会被修改（见 getFinalAnswerViews）。
  const finalAnswerViewCache = useMemo(() => new WeakMap<AssistantMessage, FinalAnswerViews>(), []);
  const inputHistory = useMemo(() => {
    const seen = new Set<string>();
    const history: string[] = [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const text = getUserInputText(messages[i]);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      history.push(text);
      if (history.length >= 50) break;
    }
    return history.reverse();
  }, [messages]);
  const messageRefs = useMessageRefs(messageRenderIndex.visibleCount);
  // 大纲跳转的目标轮次：等它进入已加载消息后，再按分组表把窗口移到它所在的那一段。
  // （在大纲里点开之前，目标可能还在未加载的历史页里。）
  const [revealEntryId, setRevealEntryId] = useState<string | null>(null);
  const revealHistoryForMinimap = useCallback((entryId?: string) => {
    if (entryId) {
      setRevealEntryId(entryId);
      setRevealedTaskTarget({ entryId });
      return;
    }
    setRenderWindow({ key: renderWindowKey, count: MAX_MOUNTED_HISTORY_GROUPS, offset: 0 });
  }, [renderWindowKey]);

  // 长会话只挂载最新 160 个消息组：目标组不在窗口里时，大纲拿不到对应节点，跳转会静默停在原地。
  // 这里与全局搜索用同一套偏移计算（offset 从末尾回退的组数），并等 entryIds 真正包含目标后才算。
  useEffect(() => {
    if (!revealEntryId) return;
    if (!entryIds.includes(revealEntryId)) return;
    const { entryGroups, total } = historyGroupWindowRef.current;
    const offset = windowOffsetForGroup(entryGroups.get(revealEntryId), total, MAX_MOUNTED_HISTORY_GROUPS);
    setRenderWindow({ key: renderWindowKey, count: MAX_MOUNTED_HISTORY_GROUPS, offset });
    setRevealEntryId(null);
  }, [entryIds, renderWindowKey, revealEntryId]);

  // 切换会话时丢弃上一会话遗留的跳转目标。
  useEffect(() => {
    setRevealEntryId(null);
    setRevealedTaskTarget(null);
  }, [renderWindowKey]);

  const isEmptyNew = isNew && messages.length === 0 && !isStreaming && !sessionBusy;
  const matchedWorktreeState = worktreeState && messageCwd && worktreeState.forCwd === messageCwd
    ? worktreeState
    : null;
  const effectiveWorktrees = useMemo(() => {
    if (matchedWorktreeState && matchedWorktreeState.worktrees.length > 0) {
      return matchedWorktreeState.worktrees;
    }
    if (!session && messageCwd && newSessionWorktrees.some((wt) => wt.path === messageCwd)) {
      return newSessionWorktrees;
    }
    return [];
  }, [matchedWorktreeState, messageCwd, newSessionWorktrees, session]);
  const workspaceGit = useWorkspaceGit(panel ? null : messageCwd, gitRefreshTick);
  // 浮卡与底栏共用同一批轮询状态，避免重复请求，操作结果两处实时同步
  const sharedDevServers = useDevServers(panel ? null : messageCwd);
  const sharedScheduled = useScheduledTasks(panel ? null : messageCwd);
  const sharedBackground = useBackgroundCommands(panel ? null : messageCwd);
  activityRefreshRef.current = (toolName) => {
    // 工具创建的活动立即补读；其他页面/进程创建的活动由可见页轮询发现。
    const bundled = toolName === "codemode" || toolName === "mcp";
    if (bundled || toolName.startsWith("server_")) void sharedDevServers.refresh();
    if (bundled || toolName.startsWith("schedule_")) void sharedScheduled.refresh();
    if (bundled || toolName.startsWith("bash_background")) void sharedBackground.refresh();
  };

  const todoWidget = useMemo(
    () => displayExtensionWidgets.find((widget) => widget.key === TODO_WIDGET_KEY),
    [displayExtensionWidgets],
  );
  const [serverArtifacts, setServerArtifacts] = useState<SessionArtifact[] | null>(null);
  const [artifactRefreshTick, setArtifactRefreshTick] = useState(0);
  const artifactToolResults = useMemo(() => {
    if (completedActiveToolResults.size === 0) return historicalRenderIndex.toolResults;
    if (historicalRenderIndex.toolResults.size === 0) return completedActiveToolResults;
    const merged = new Map(historicalRenderIndex.toolResults);
    for (const [callId, result] of completedActiveToolResults) merged.set(callId, result);
    return merged;
  }, [completedActiveToolResults, historicalRenderIndex]);
  const liveSessionArtifacts = useMemo(
    () => (panel ? [] : collectSessionArtifacts(messages, artifactToolResults, messageCwd)),
    [artifactToolResults, messageCwd, messages, panel],
  );
  const sessionMutationCount = useMemo(
    () => (panel ? 0 : countSessionFileMutations(messages, artifactToolResults)),
    [artifactToolResults, messages, panel],
  );
  // 仅在会话内真正出现新产物或产物更新时变更签名，避免普通只读工具结束触发产物存在性遍历
  const liveArtifactSignature = useMemo(
    () => liveSessionArtifacts.map((item) => `${item.id}@${item.version ?? 0}@${item.timestamp ?? 0}`).join("|"),
    [liveSessionArtifacts],
  );
  const sessionArtifacts = useMemo(() => {
    const source = serverArtifacts ?? liveSessionArtifacts;
    return source.filter((item) => !hiddenArtifactIds.has(item.id) && !hiddenArtifactIds.has(item.path));
  }, [hiddenArtifactIds, liveSessionArtifacts, serverArtifacts]);

  // 切换/重开会话时恢复该会话手动隐藏的产物集合，并重置确认框与服务端产物缓存
  useEffect(() => {
    setPendingWorktreeConfirm(null);
    setServerArtifacts(null);
    setHiddenArtifactIds(loadHiddenArtifactIds(session?.id));
  }, [session?.id, newSessionCwd]);

  // 由服务端按当前活动分支返回完整产物列表（含尚未翻页加载的早期产物，并自动排除已删除本地文件）
  // 触发条件与通用工具结束事件解耦：首屏上下文就绪后再延迟拉取，避免与 /context 抢占连接或连发两次
  useEffect(() => {
    if (panel || !session?.id) {
      setServerArtifacts(null);
      return;
    }
    if (loading) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetch(`/api/sessions/${encodeURIComponent(session.id)}/artifacts`, {
        signal: controller.signal,
        cache: "no-store",
      })
        .then(async (res) => {
          if (!res.ok) return null;
          return res.json() as Promise<{ artifacts?: SessionArtifact[] }>;
        })
        .then((data) => {
          if (controller.signal.aborted || !Array.isArray(data?.artifacts)) return;
          setServerArtifacts(data.artifacts);
        })
        .catch(() => {
          // 查询失败时回退到当前已加载消息页的产物列表，不阻塞界面
        });
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [artifactRefreshTick, liveArtifactSignature, loading, panel, session?.id]);

  const handleWorkspaceSwitchBranch = useCallback(async (branch: string) => {
    const result = await workspaceGit.switchBranch(branch);
    if (result.ok) {
      onGitBranchChanged?.();
    }
    return result;
  }, [onGitBranchChanged, workspaceGit]);

  const handleWorkspaceSelectWorktree = useCallback((worktree: WorktreeInfo) => {
    if (!session) {
      onNewSessionCwdChange?.(worktree.path);
      return;
    }
    setPendingWorktreeConfirm(worktree);
  }, [onNewSessionCwdChange, session]);

  const handleWorkspaceCreateWorktree = useCallback(async (branch: string) => {
    if (!onCreateWorktree || !matchedWorktreeState) return;
    const startNavKey = navigationKey;
    const created = await onCreateWorktree(branch);
    // 创建期间如果用户已切到其他项目或会话，忽略旧导航的后续动作
    if (!isNavigationActive(startNavKey)) return;
    if (!session) {
      onNewSessionCwdChange?.(created.path);
    } else {
      setPendingWorktreeConfirm(created);
    }
  }, [isNavigationActive, matchedWorktreeState, navigationKey, onCreateWorktree, onNewSessionCwdChange, session]);

  const handleHideArtifact = useCallback((artifactId: string) => {
    setHiddenArtifactIds((prev) => {
      const next = new Set(prev);
      next.add(artifactId);
      saveHiddenArtifactIds(session?.id, next);
      return next;
    });
  }, [session?.id]);

  const handleDeleteArtifactFile = useCallback(async (artifact: SessionArtifact) => {
    if (!session?.id) return { ok: false, error: t("workspaceHud.deleteFailed") };
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}/artifacts/delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filePath: artifact.path }),
      });
      const data = await response.json().catch(() => ({})) as { deleted?: boolean; trashed?: boolean; error?: string };
      if (!response.ok || !data.deleted) {
        return { ok: false, error: data.error ?? `HTTP ${response.status}` };
      }
      // 删除本地文件后仅更新存在性列表，不写入持久化隐藏集合，避免日后同路径重新生成时被误隐藏
      setServerArtifacts((prev) => (
        prev
          ? prev.filter((item) => item.kind === "web" || item.path !== artifact.path)
          : prev
      ));
      setArtifactRefreshTick((n) => n + 1);
      onFilesUploaded?.();
      return { ok: true, trashed: data.trashed === true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }, [onFilesUploaded, session?.id, t]);

  const canCreateWorktreeHere = Boolean(onCreateWorktree && matchedWorktreeState);
  const composerLeadingToolbar = !panel && messageCwd ? (
    <ComposerContextPill
      cwd={messageCwd}
      isNewSession={!session}
      git={workspaceGit}
      worktrees={effectiveWorktrees}
      onSwitchBranch={handleWorkspaceSwitchBranch}
      onSelectWorktree={handleWorkspaceSelectWorktree}
      onCreateWorktree={canCreateWorktreeHere ? handleWorkspaceCreateWorktree : undefined}
      compact={isMobile}
    />
  ) : undefined;

  const workspaceHudElement = !panel && messageCwd ? (
    <WorkspaceHud
      cwd={messageCwd}
      sessionId={session?.id}
      isNewSession={!session}
      isMobile={isMobile}
      // 移动端顶栏只剩这一处能看出当前是哪个会话。
      sessionTitle={session ? (session.name || (session.firstMessage !== "(no messages)" ? session.firstMessage : "") || t("i18n.newSession")).replace(/\s+/g, " ").slice(0, 120) : undefined}
      git={workspaceGit}
      worktrees={effectiveWorktrees}
      artifacts={sessionArtifacts}
      sessionMutationCount={sessionMutationCount}
      todoWidget={todoWidget}
      subagents={hudSubagents}
      onSwitchBranch={handleWorkspaceSwitchBranch}
      onSelectWorktree={handleWorkspaceSelectWorktree}
      onCreateWorktree={canCreateWorktreeHere ? handleWorkspaceCreateWorktree : undefined}
      onOpenFileDiff={(filePath, fileName) => {
        if (onOpenFileDiff) {
          onOpenFileDiff(filePath, fileName);
        } else {
          onOpenFile?.(filePath);
        }
      }}
      onOpenArtifactFile={(filePath) => onOpenFile?.(filePath)}
      onHideArtifact={handleHideArtifact}
      onDeleteArtifactFile={handleDeleteArtifactFile}
      onRefreshArtifacts={() => setArtifactRefreshTick((n) => n + 1)}
      onOpenServerPreview={onOpenServerPreview}
      onOpenSubagent={onOpenSubagent}
      sharedDevServers={sharedDevServers}
      sharedScheduled={sharedScheduled}
      sharedBackground={sharedBackground}
    />
  ) : null;

  const chatInputElement = (
    <ChatInput
      ref={chatInputRef}
      onSend={handleSend}
      sendError={sendError}
      onAbort={handleAbort}
      onSideChat={onSideSession && !isHiddenRelation(session?.relation) ? askInSideChat : undefined}
      onQueuedSubmit={agentRunning ? handleQueuedSubmit : undefined}
      isStreaming={sessionBusy}
      creationSettingsLocked={creationSettingsLocked}
      // runtime 已就绪但扩展仍在绑定：显式等待，不能让发送变成静默排队。
      extensionsInitializing={pendingNewSessionView.extensionsPending}
      modelState={modelState}
      modelActions={modelActions}
      missingCwd={missingCwd}
      onForkMissingCwd={canForkMissingCwd ? openForkPicker : undefined}
      allModelList={allModelList}
      onLoadAllModels={isModelScopeActive ? loadAllModels : undefined}
      contextUsage={contextUsage}
      sessionStats={sessionStats}
      onCompact={session || isNew ? handleCompact : undefined}
      onAbortCompaction={handleAbortCompaction}
      isCompacting={isCompacting}
      compactError={compactError}
      onDismissCompactError={dismissCompactError}
      compactResult={compactResult}
      toolPreset={toolPreset}
      customToolNames={customToolNames}
      activeToolNames={activeToolNames}
      pinnedToolNames={pinnedToolNames}
      toolSelectionKnown={toolSelectionKnown}
      toolSelectionPending={toolSelectionPending}
      onToolPresetChange={(session && !isHiddenRelation(session.relation)) || isNew ? handleToolPresetChange : undefined}
      onRefreshTools={refreshTools}
      retryInfo={retryInfo}
      queuedMessages={queuedMessages}
      inputHistory={inputHistory}
      onRecallQueue={handleRecallQueue}
      slashCommands={slashCommands}
      slashCommandsLoading={slashCommandsLoading}
      onLoadSlashCommands={loadSlashCommands}
      onGetArgumentCompletions={requestArgumentCompletions}
      extensionUiOpen={Boolean(extensionDialog || extensionCustomUi)}
      onBuiltinCommand={handleBuiltinSlashCommand}
      soundEnabled={soundEnabled}
      onSoundToggle={onSoundToggle}
      onAudioUnlock={unlockAudio}
      notificationEnabled={notificationEnabled}
      notificationPermission={notificationPermission}
      onNotificationToggle={onNotificationToggle}
      draftKey={session?.id ?? (newSessionCwd ? freshDraftKey(newSessionCwd) : undefined)}
      cwd={session?.cwd ?? newSessionCwd}
      stashSession={session ? { id: session.id, label: session.name || session.firstMessage || session.id } : undefined}
      stashSendDisabled={Boolean(editEntryId)}
      onAttachFiles={onAttachFiles}
      newSessionWorktrees={!session ? newSessionWorktrees : undefined}
      newSessionCwd={!session ? newSessionCwd : undefined}
      onNewSessionCwdChange={onNewSessionCwdChange}
      // 移动端已有会话：顶栏已经写了项目与分支，输入框上方那排胶囊不再重复；输入框收成一行。
      leadingTopToolbar={isMobile && session ? null : composerLeadingToolbar}
      mobileCollapsibleControls={isMobile && Boolean(session)}
    />
  );

  // 提示浮层锚定在输入框上方：ask 问卷、扩展请求（选择/确认/输入/编辑）与终端式面板共用同一处，
  // 卡片外观也统一成 ask 问卷那一套（components/ExtensionCard.tsx）。同一时刻只显示一条，优先
  // 问卷、其次扩展请求、最后 custom 面板：以前它们分别是三套浮层，会互相叠在一起。
  const pendingExtensionDialog = !askQuestionnaire && extensionDialog && extensionDialog.method !== "select"
    ? extensionDialog
    : null;
  const pendingCustomUi = !askQuestionnaire && !extensionDialog ? extensionCustomUi : null;
  const askFlyoutId = askQuestionnaire?.toolCallId ?? extensionDialog?.id ?? pendingCustomUi?.id ?? null;
  const askFlyoutTitle = askQuestionnaire
    ? askQuestionnaire.questions[0]?.question ?? ""
    : extensionDialog
      ? stripAnsi(extensionDialog.title)
      : t("chat.extensionPanel");
  // 收起时卡片只是隐藏，不卸载：展开回来要知道该让哪个控件重新拿到焦点。
  const askFlyoutCollapsed = askFlyoutId !== null && collapsedAskId === askFlyoutId;
  const askFlyoutCard = askQuestionnaire ? (
    <AskQuestionnaire
      key={askQuestionnaire.toolCallId}
      questionnaire={askQuestionnaire}
      onSubmit={submitAskQuestionnaire}
      onCancel={cancelAskQuestionnaire}
      onCollapse={() => setCollapsedAskId(askQuestionnaire.toolCallId)}
    />
  ) : extensionDialog?.method === "select" ? (
    <AskDialog
      request={extensionDialog}
      onSelect={(request, value) => respondToExtensionUi(request, { value })}
      onCancel={(request) => respondToExtensionUi(request, { cancelled: true })}
      onCustomSubmit={(request, sentinelText, text) => {
        // 先回送 sentinel 原文触发 pi 的 input 分支，同时登记待提交文本，
        // 随后的 input 请求到达时由 useAgentSession 自动应答（不弹窗）。
        const prefix = request.title.split("\n\n--- ")[0];
        armCustomAnswer(prefix, text);
        respondToExtensionUi(request, { value: sentinelText });
      }}
      onCollapse={() => setCollapsedAskId(extensionDialog.id)}
    />
  ) : pendingExtensionDialog ? (
    <ExtensionDialog
      key={pendingExtensionDialog.id}
      request={pendingExtensionDialog}
      onRespond={respondToExtensionUi}
      onCollapse={() => setCollapsedAskId(pendingExtensionDialog.id)}
      collapsed={askFlyoutCollapsed}
    />
  ) : pendingCustomUi ? (
    <ExtensionCustomPanel
      key={pendingCustomUi.id}
      request={pendingCustomUi}
      onInput={sendExtensionCustomInput}
      onCollapse={() => setCollapsedAskId(pendingCustomUi.id)}
      collapsed={askFlyoutCollapsed}
    />
  ) : null;
  const askDialogElement = askFlyoutId !== null && askFlyoutCard ? (
    <AskInputFlyout
      flyoutId={askFlyoutId}
      title={askFlyoutTitle}
      expiresAt={!askQuestionnaire && extensionDialog?.method === "select" ? extensionDialog.expiresAt : undefined}
      isMobile={isMobile}
      collapsed={askFlyoutCollapsed}
      onCollapsedChange={(nextCollapsed) => setCollapsedAskId(nextCollapsed ? askFlyoutId : null)}
    >
      {askFlyoutCard}
    </AskInputFlyout>
  ) : null;
  // 首屏加载中或加载失败时整块聊天区被空状态替换，输入框也还没挂载；但 ask 问卷与待处理
  // 选择只依赖事件流（服务端按连接重放），与 /context 的进度无关。把它单独锚在面板底部，
  // 切换到一个很长的会话、慢网，或首屏被外部写入挡住时，用户不必等首屏落地（或刷新）才看到。
  // 扩展请求（确认/输入）只在正常分支渲染：它们要能回送响应，加载失败时挂出来只是死路。
  const askOnlyElement = askQuestionnaire || extensionDialog?.method === "select" ? askDialogElement : null;
  const pendingAskSlot = askOnlyElement ? (
    <div className="chat-main-pane relative flex flex-shrink-0 flex-col pb-4">
      <div className="relative">{askOnlyElement}</div>
    </div>
  ) : null;

  if (loading) {
    // 面板结构照常保留，ask 浮层才能按输入框的位置定位（它读的是最近的 .chat-window）。
    return (
      <div className="chat-window chat-content flex h-full min-w-0 flex-col overflow-hidden">
        <div className="flex flex-1 items-center justify-center text-text-muted">
          {t("chat.loadingSession")}
        </div>
        {pendingAskSlot}
      </div>
    );
  }

  if (error) {
    // 外部写入把上下文挡在外面时，队列里只存在服务器内存中的消息还能取回：先取回再重新加载，
    // 否则刷新后聊天区只剩这句话，输入框和「移回」一起消失。
    const recallable = blockedRecall ? blockedRecall.steering.length + blockedRecall.followUp.length : 0;
    return (
      <div className="chat-window chat-content flex h-full min-w-0 flex-col overflow-hidden">
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          {externalWriteBlocked && recalledPending ? (
            // 服务端那句是「等写入完成后刷新」，可这时刷新正好丢掉刚取回的消息：换成应用内提示。
            <div className="text-text-muted">{t("chat.externalWriteBlockedTitle")}</div>
          ) : (
            <div className="text-red-400">{error}</div>
          )}
          {recallError && <div className="text-red-400">{recallError}</div>}
          {recallable > 0 ? (
            <div className="flex flex-col items-center gap-2">
              <p className="text-sm text-text-muted">
                {/* 只有外部写入冲突才提「另一个程序写入了」：普通 500 也能让队列里剩下可取回的消息。 */}
                {externalWriteBlocked
                  ? t("chat.externalWriteRecallHint", { count: recallable })
                  : t("chat.queuedRecallHint", { count: recallable })}
              </p>
              <button
                type="button"
                className="rounded-md border border-border bg-surface px-3 py-1.5 text-sm hover:bg-hover"
                onClick={() => { void handleRecallBlockedQueue(); }}
              >
                {t("chat.externalWriteRecall")}
              </button>
            </div>
          ) : recalledPending ? (
            // 取回的消息现在只在页面内存的草稿里：刷新就真丢了，所以只让他在本页重试。
            <p className="text-sm text-text-muted">{t("chat.externalWriteRecalled")}</p>
          ) : null}
          {/* 加载错误页始终给一个应用内重试：错误会变（外部写入 → 普通 500），而刷新会丢掉
              内存里的草稿。文案仍按 externalWriteBlocked 区分是哪一种。 */}
          <button
            type="button"
            className="rounded-md border border-border bg-surface px-3 py-1.5 text-sm hover:bg-hover"
            onClick={handleRetryBlockedLoad}
          >
            {t("chat.externalWriteRetry")}
          </button>
        </div>
        {/* 外部写入时回答会被服务端拒绝（磁盘超前不允许派发命令），挂出来只会变成死路；
            其余失败（500、断网）弹窗照常能答，别让首屏失败把它一起藏掉。 */}
        {externalWriteBlocked ? null : pendingAskSlot}
      </div>
    );
  }

  return (
    <div
      className="chat-window chat-content relative flex h-full min-w-0 flex-col overflow-hidden"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isMobile
        ? mobileWorkspaceTarget && workspaceHudElement && createPortal(workspaceHudElement, mobileWorkspaceTarget)
        : workspaceHudElement}
      {pendingWorktreeConfirm && (
        <div
          className="workspace-hud-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t("workspaceHud.openNewSessionTitle")}
          onClick={(event) => {
            if (event.target === event.currentTarget) setPendingWorktreeConfirm(null);
          }}
        >
          <div className="workspace-hud-modal">
            <div style={{ fontSize: 14.5, fontWeight: 600, color: "var(--text)" }}>
              {t("workspaceHud.openNewSessionTitle")}
            </div>
            <div style={{ fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.55 }}>
              {t("workspaceHud.openNewSessionDesc", {
                current: getFileName(messageCwd ?? ""),
              })}
            </div>
            <div className="workspace-hud-modal-path">
              {pendingWorktreeConfirm.path}
              {pendingWorktreeConfirm.branch ? `  (⎇ ${pendingWorktreeConfirm.branch})` : ""}
            </div>
            <div className="workspace-hud-modal-actions">
              <button
                type="button"
                className="workspace-hud-mini-btn"
                style={{ padding: "5px 11px", fontSize: 12 }}
                onClick={() => setPendingWorktreeConfirm(null)}
              >
                {t("workspaceHud.stayCurrentSession")}
              </button>
              <button
                type="button"
                className="workspace-hud-mini-btn is-primary"
                style={{ padding: "5px 12px", fontSize: 12, fontWeight: 500 }}
                onClick={() => {
                  const targetPath = pendingWorktreeConfirm.path;
                  setPendingWorktreeConfirm(null);
                  onOpenNewSessionInWorktree?.(targetPath);
                }}
              >
                {t("workspaceHud.openNewSessionConfirm")}
              </button>
            </div>
          </div>
        </div>
      )}
      {showNotificationPrompt && (
        <aside className={notificationStyles.prompt} role="dialog" aria-labelledby="completion-notification-title">
          <div className={notificationStyles.copy}>
            <strong id="completion-notification-title">{t("chat.notificationPromptTitle")}</strong>
            <span>{t("chat.notificationPromptBody")}</span>
          </div>
          <div className={notificationStyles.actions}>
            <button type="button" className={notificationStyles.laterButton} onClick={dismissNotificationPrompt}>
              {t("chat.notificationPromptLater")}
            </button>
            <button type="button" className={notificationStyles.enableButton} onClick={onNotificationToggle}>
              {t("chat.notificationPromptEnable")}
            </button>
          </div>
        </aside>
      )}
      {isDragOver && !sessionBusy && (
        <div className="pointer-events-none absolute inset-0 z-50 flex animate-[drop-zone-in_0.15s_ease_both] items-center justify-center bg-[rgba(37,99,235,0.06)] backdrop-blur-[1px]">
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            {[0, 0.8, 1.6].map((delay) => (
              <div
                key={delay}
                className="absolute h-[720px] w-[720px] rounded-full border-[1.5px] border-solid border-[rgba(37,99,235,0.5)] animate-[drop-ripple_2.4s_ease-out_infinite_backwards]"
                style={{ transformOrigin: "center", animationDelay: `${delay}s` }}
              />
            ))}
          </div>
          <svg
            width="280" height="280" viewBox="0 0 140 140" fill="none" xmlns="http://www.w3.org/2000/svg"
            className="drop-shadow-[0_6px_18px_rgba(37,99,235,0.18)]"
          >
            <rect x="28" y="44" width="84" height="60" rx="8" fill="rgba(37,99,235,0.08)" stroke="rgba(37,99,235,0.50)" strokeWidth="1.8"/>
            <path d="M36 100 L54 72 L68 88 L80 74 L104 100Z" fill="rgba(37,99,235,0.16)" stroke="rgba(37,99,235,0.40)" strokeWidth="1.4" strokeLinejoin="round"/>
            <circle cx="96" cy="58" r="8" fill="rgba(37,99,235,0.22)" stroke="rgba(37,99,235,0.55)" strokeWidth="1.6"/>
            <g stroke="rgba(37,99,235,0.45)" strokeWidth="1.4" strokeLinecap="round">
              <line x1="96" y1="46" x2="96" y2="43"/>
              <line x1="96" y1="70" x2="96" y2="73"/>
              <line x1="84" y1="58" x2="81" y2="58"/>
              <line x1="108" y1="58" x2="111" y2="58"/>
              <line x1="87.5" y1="49.5" x2="85.4" y2="47.4"/>
              <line x1="104.5" y1="66.5" x2="106.6" y2="68.6"/>
              <line x1="104.5" y1="49.5" x2="106.6" y2="47.4"/>
              <line x1="87.5" y1="66.5" x2="85.4" y2="68.6"/>
            </g>
          </svg>
        </div>
      )}

      {isEmptyNew ? (
        <div className="chat-main-pane flex flex-1 flex-col items-center justify-center overflow-y-auto px-4 pt-14 pb-8 sm:py-8">
          <div className="w-full" style={{ maxWidth: "var(--chat-content-max-width, 820px)" }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                marginLeft: isMobile ? 16 : CHAT_MINIMAP_LEFT_PADDING,
                marginRight: 16,
                marginBottom: 46,
                fontFamily: "var(--font-mono)",
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0, flex: 1, lineHeight: 1.4, overflow: "hidden" }}>
                <div style={{ display: "flex", alignItems: "baseline", gap: 10, minWidth: 0, overflow: "hidden" }}>
                  <span style={{ fontSize: 28, fontWeight: 700, letterSpacing: 0, color: "var(--text)", flexShrink: 0, whiteSpace: "nowrap" }}>π</span>
                  <span style={{ fontSize: 22, color: "var(--text)", fontWeight: 700, letterSpacing: 0, flexShrink: 0, whiteSpace: "nowrap" }}>Pi Web</span>
                  <NewSessionUpdateLink label={(version) => t("appUpdate.releaseNotes", { version })} />
                </div>
              </div>
            </div>
            <NoticeShelf
              notices={notices}
              copyLabel={t("i18n.copy")}
              copiedLabel={t("session.copied")}
              onToggleExpanded={setNoticeExpanded}
            />
            <div className="relative">
              {askDialogElement}
              {chatInputElement}
            </div>
          </div>
        </div>
      ) : (
      <>
      <div className="chat-scroll-pane relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <div className="notice-shelf-overlay">
          <NoticeShelf
            notices={notices}
            copyLabel={t("i18n.copy")}
            copiedLabel={t("session.copied")}
            onToggleExpanded={setNoticeExpanded}
            floating
          />
        </div>
        <div
          ref={scrollContainerRef}
          data-chat-scroll-container
          className={`min-w-0 flex-1 overflow-x-hidden overflow-y-auto pt-4 [scrollbar-gutter:stable]${askDialogElement ? " chat-scroll-ask-reserve" : ""}`}
          style={{ visibility: pendingScrollRestore ? "hidden" : undefined }}
        >
          <div className="chat-transcript-inset" style={{ padding: `0 ${CHAT_COLUMN_PADDING}px 38px ${isMobile ? CHAT_COLUMN_PADDING : CHAT_MINIMAP_LEFT_PADDING}px` }}>
            <div ref={messageContentRef} style={{ maxWidth: "var(--chat-content-max-width, 820px)", margin: "0 auto" }}>
            {(() => {
              const { visibleRefIndexByMessage, writtenFilesByFinalAssistant } = messageRenderIndex;
              // 工具流式输出期间（每 150ms）活动结果会换来一个新 Map。整条历史都拿它，
              // 每个 MessageView 的 props 每帧都变，memo 全部失效；只有当前回合的消息
              // 可能含有正在跑的工具调用，历史消息拿「历史 + 已完成」的稳定引用即可。
              const liveToolResults = messageRenderIndex.toolResults;
              const restingToolResults = artifactToolResults;
              let liveTurnStartIndex = 0;
              for (let i = messages.length - 1; i >= 0; i--) {
                if (messages[i].role === "user") { liveTurnStartIndex = i; break; }
              }
              const toolResultsFor = (idx: number) => (idx >= liveTurnStartIndex ? liveToolResults : restingToolResults);
              // Anchor for live-tail detection and scroll positioning: the last
              // user message, or a compaction summary when compaction replaced it.
              let lastAnchorIdx = -1;
              let lastRenderedMessageIdx = -1;
              for (let i = messages.length - 1; i >= 0; i--) {
                if (messages[i].role === "user" || messages[i].role === "assistant") { lastRenderedMessageIdx = i; break; }
              }
              for (let i = messages.length - 1; i >= 0; i--) {
                if (turnAnchors[i]) { lastAnchorIdx = i; break; }
              }

              const attachVisibleRef = (idx: number, refIndex: number) => (el: HTMLDivElement | null) => {
                messageRefs.current[refIndex] = el;
                if (idx === lastAnchorIdx) { (lastUserMsgRef as { current: HTMLDivElement | null }).current = el; }
              };

              const taskRevealTargets = [
                pendingSearchScroll ? { entryId: pendingSearchScroll.entryId, token: pendingSearchScroll } : null,
                revealedTaskTarget ? { entryId: revealedTaskTarget.entryId, token: revealedTaskTarget } : null,
                pendingScrollRestore ? { entryId: pendingScrollRestore.anchorEntryId, token: pendingScrollRestore } : null,
              ];
              const revealTaskRange = (start: number, end: number) => taskReturnRevealToken(entryIds, start, end, taskRevealTargets);
              const renderMessage = (idx: number, options: { attachRef?: boolean; keyPrefix?: string; messageOverride?: AgentMessage; showTimestamp?: boolean; writtenFiles?: WrittenFile[]; visibleBlockOffset?: number; visibleBlockLimit?: number; hiddenProcessBlockCount?: number; recoverTruncation?: boolean; turnDurationMs?: number; withNotices?: boolean; finalAnswer?: boolean; taskReturnExpanded?: boolean; onToggleTaskReturn?: () => void; showModelLine?: boolean; showFooter?: boolean; tightGap?: boolean; hideStatus?: boolean } = {}): ReactNode => {
                const msg = options.messageOverride ?? messages[idx];
                if (msg.role === "custom" && msg.customType === SIDE_BOUNDARY_MESSAGE_TYPE) return <SideChatDivider key="side-chat-divider" />;
                if (isHiddenCustomMessage(msg)) return null;
                // pi's notices.* (#1265): read from the stored message, not a turn view's copy.
                const notices = options.withNotices === false ? [] : getTranscriptNotices(messages[idx]);
                const isVisible = hasTurnRef(msg, turnAnchors[idx]);
                const currentRefIdx = visibleRefIndexByMessage.get(idx);
                const keyPrefix = options.keyPrefix ?? "message";
                // 不能只用 entry id：本轮发送或流式产生的消息要等重读文件后才有 id（#1184）。
                const messageKey = messageKeys[idx] ?? idx;
                let showTimestamp = msg.role === "assistant";
                // 流式尾消息沿用现有处理，避免与流式气泡重复显示。
                if (showTimestamp && isStreaming && idx === messages.length - 1) {
                  showTimestamp = false;
                }
                if (options.showTimestamp !== undefined) showTimestamp = options.showTimestamp;
                // A prompt sent during the run: its entry id, for New session only (#1746).
                const liveEntryId = entryIds[idx] === undefined ? liveUserEntryIds.get(messages[idx]) : undefined;
                const view = (
                  <MessageView
                    key={`${keyPrefix}-view-${messageKey}`}
                    message={msg}
                    taskReturnInfo={taskSources.displayInfos[idx] ?? undefined}
                    toolResults={toolResultsFor(idx)}
                    toolClocks={toolClocks}
                    modelNames={modelState.names}
                    cwd={messageCwd}
                    onOpenFile={onOpenFile}
                    onOpenSubagent={onOpenSubagent}
                    entryId={entryIds[idx]}
                    searchBlockIndex={pendingSearchScroll && entryIds[idx] === pendingSearchScroll.entryId
                      ? pendingSearchScroll.blockIndex
                      : undefined}
                    onFork={isNew || !(entryIds[idx] ?? liveEntryId) || bashRunning ? undefined : handleFork}
                    forkEntryId={liveEntryId}
                    forking={forkingEntryId === (entryIds[idx] ?? liveEntryId)}
                    onEditContent={sessionBusy ? undefined : handleEditContent}
                    onCancelEdit={cancelEdit}
                    isEditing={editEntryId === entryIds[idx]}
                    showTimestamp={showTimestamp}
                    prevTimestamp={idx > 0 ? (messages[idx - 1] as AgentMessage & { timestamp?: number }).timestamp : undefined}
                    sessionId={session?.id ?? sessionIdRef.current ?? undefined}
                    writtenFiles={options.writtenFiles}
                    visibleBlockOffset={options.visibleBlockOffset}
                    visibleBlockLimit={options.visibleBlockLimit}
                    hiddenProcessBlockCount={options.hiddenProcessBlockCount}
                    turnDurationMs={options.turnDurationMs}
                    onCompact={options.recoverTruncation ? handleCompact : undefined}
                    isCompacting={options.recoverTruncation ? isCompacting : undefined}
                    compactError={options.recoverTruncation ? compactError : undefined}
                    markAnswerHeadings={options.finalAnswer}
                    taskReturnExpanded={options.taskReturnExpanded}
                    taskReturnRevealToken={revealTaskRange(idx, idx + 1)}
                    onToggleTaskReturn={options.onToggleTaskReturn}
                    showModelLine={options.showModelLine}
                    showFooter={options.showFooter}
                    hideStatus={options.hideStatus}
                    tightGap={options.tightGap}
                  />
                );
                const noticeLines = notices.length > 0 ? <TranscriptNoticeLines key={`${keyPrefix}-notices-${messageKey}`} notices={notices} /> : null;
                if (idx === lastAnchorIdx && (!isVisible || currentRefIdx === undefined)) {
                  return (
                    <div key={`${keyPrefix}-${messageKey}`} data-entry-id={entryIds[idx]} data-scroll-part={keyPrefix} data-answer={options.finalAnswer ? "1" : undefined} ref={(el) => {
                      (lastUserMsgRef as { current: HTMLDivElement | null }).current = el;
                      if (idx === lastRenderedMessageIdx) lastRenderedMessageRef.current = el;
                    }}>
                      {view}
                      {noticeLines}
                    </div>
                  );
                }
                // 有无提示都保持同一结构，重读后新出现的提示行不会让消息重挂载。
                if (!isVisible || currentRefIdx === undefined) return options.taskReturnExpanded === undefined
                  ? <Fragment key={`${keyPrefix}-${messageKey}`}>{view}{noticeLines}</Fragment>
                  : <div key={`${keyPrefix}-${messageKey}`} data-entry-id={entryIds[idx]} data-scroll-part={keyPrefix}>{view}{noticeLines}</div>;
                return (
                  <div key={`${keyPrefix}-${messageKey}`} data-entry-id={entryIds[idx]} data-scroll-part={keyPrefix} data-answer={options.finalAnswer ? "1" : undefined} ref={options.attachRef === false ? undefined : (el) => {
                    attachVisibleRef(idx, currentRefIdx)(el);
                    if (idx === lastRenderedMessageIdx) lastRenderedMessageRef.current = el;
                  }}>
                    {view}
                    {noticeLines}
                  </div>
                );
              };

              const displayAnchors = turnAnchors.map((anchor, index) => anchor || taskSources.ownAnchors[index]);
              const { groups, liveTailStartIndex } = buildMessageRenderGroups(messages, {
                isAnchor: (_message, index) => displayAnchors[index],
                findFinalAssistantIndex,
                busy: sessionBusy || isStreaming,
                lastAnchorIndex: displayAnchors.findLastIndex(Boolean),
              });
              // 只折独立的任务回合。流式、待回答问卷、未完成的工具和失败的模型回复保持可见。
              const taskReturnByGroup = groups.map((group) => {
                if (!taskSources.ownAnchors[group.start] || !canFoldTaskReturnGroup(messages, group, toolResultsFor(group.start))) return null;
                return taskSources.infos[group.start];
              });
              const groupRevealToken = (group: MessageRenderGroup) => revealTaskRange(group.start, group.end);
              const renderTaskTurn = (groupIndex: number): ReactNode => renderGroup(groups[groupIndex], {
                taskReturn: taskReturnByGroup[groupIndex],
                revealToken: groupRevealToken(groups[groupIndex]),
              });
              const renderStreamingMessage = (): ReactNode => {
                if (!isStreaming || !hasStreamingContent) return null;
                return (
                  <StreamingReply
                    store={streamingStore}
                    messageRef={lastRenderedMessageRef}
                    toolResults={liveToolResults}
                    toolClocks={toolClocks}
                    modelNames={modelState.names}
                    cwd={messageCwd}
                    sessionId={session?.id ?? sessionIdRef.current ?? undefined}
                    onOpenFile={onOpenFile}
                    onOpenSubagent={onOpenSubagent}
                  />
                );
              };

              const renderGroup = (group: MessageRenderGroup, options: { taskReturn?: TaskReturnInfo | null; revealToken?: unknown; skipAnchor?: boolean } = {}): ReactNode => {
                const { start, end, finalAssistantIdx, isLiveTail } = group;
                const hasAnchor = displayAnchors[start];
                const processStart = hasAnchor ? start + 1 : start;
                // 隐藏的整轮不构造消息 JSX；展开时再沿普通渲染入口挂载。
                if (options.taskReturn) {
                  // 折叠只收过程：本轮最后的正式回复留在折叠外面，不点开也能读到结论。
                  const trailingReplyIndex = taskTurnTrailingReplyIndex(messages, group);
                  return (
                    <TaskReturnTurn
                      key={"task-turn-" + (messageKeys[start] ?? start)}
                      revealToken={options.revealToken}
                      renderRow={(expanded, toggle) => (
                        <>
                          {renderMessage(start, { taskReturnExpanded: expanded, onToggleTaskReturn: toggle })}
                          {!expanded && trailingReplyIndex !== undefined ? renderMessage(trailingReplyIndex) : null}
                        </>
                      )}
                      renderRest={() => renderGroup(group, { skipAnchor: true })}
                    />
                  );
                }
                const nodes: ReactNode[] = [];
                const finish = (): ReactNode => <Fragment key={"group-" + (messageKeys[start] ?? start)}>{nodes}</Fragment>;

                if (hasAnchor && !options.skipAnchor) nodes.push(renderMessage(start));
                // 没有锚点的片段没有起始时间；刚发送的气泡使用浏览器时钟，要等运行后重读到带 entry id 的文件条目才计时。
                const turnDurationMs = hasAnchor && entryIds[start] ? getTurnDurationMs(messages, start, end) : undefined;
                // 按原消息缓存拆分副本，MessageView 的 memo 才能在每次聊天更新时命中（#1005）。
                // 没有最终回答（本轮以工具调用结束）时没有可拆分的消息：finalAssistantIdx 为 -1，
                // 不能拿 messages[-1] 去拆分。
                const finalViews = finalAssistantIdx === -1
                  ? null
                  : getFinalAnswerViews(finalAnswerViewCache, messages[finalAssistantIdx] as AssistantMessage);
                const finalAnswerMessage = finalViews?.answer ?? null;
                const finalHasStatus = finalAnswerMessage !== null && (isAssistantAborted(finalAnswerMessage) || isAssistantTruncated(finalAnswerMessage) || getAssistantErrorMessage(finalAnswerMessage) !== null);
                const statusOnlyFinal = finalAnswerMessage !== null && finalHasStatus && !hasAssistantAnswer(finalAnswerMessage);

                /*
                 * 过程详情默认折叠：这里只收集轻量描述，真正的 JSX 等展开时再构造
                 * （`ProcessDetailsGroup` 只在展开/需要显示时才调 `renderChildren`）。
                 * 20 轮 × 20 步的会话里，折叠态不必每帧都造几百个元素和闭包。
                 */
                type ProcessDescriptor =
                  | { kind: "plain"; index: number }
                  | { kind: "notices"; index: number; notices: TranscriptNotice[] }
                  | { kind: "message"; index: number; message: AssistantMessage; visibleBlockOffset?: number; visibleBlockLimit?: number; showTimestamp: boolean; withNotices: boolean };
                type TurnSegment =
                  | {
                      kind: "process";
                      keySuffix: string;
                      descriptors: ProcessDescriptor[];
                      messageCount: number;
                      toolCallCount: number;
                      toolSteps: ProcessToolStep[];
                      refIdx: number | undefined;
                      reveal: boolean;
                      rangeStart: number;
                      rangeEnd: number;
                    }
                  | {
                      kind: "body";
                      keySuffix: string;
                      index: number;
                      message: AssistantMessage;
                      visibleBlockOffset: number;
                      visibleBlockLimit: number;
                      showTimestamp: boolean;
                      withNotices: boolean;
                    }
                  | {
                      // 侧聊分隔线这类结构标记：折进过程详情就看不见了，按原位置单独渲染。
                      kind: "solo";
                      keySuffix: string;
                      index: number;
                    };

                const segments: TurnSegment[] = [];
                let bucketDescriptors: ProcessDescriptor[] = [];
                let bucketMessageCount = 0;
                let bucketToolCount = 0;
                let bucketToolSteps: ProcessToolStep[] = [];
                let bucketRefIdx: number | undefined;
                let bucketReveal = false;
                let bucketRangeStart = processStart;
                let bucketRangeEnd = processStart;
                let segmentSeq = 0;
                // 过程覆盖整组：没有「最终回答」时全部折叠；有最终回答时，回答之后继续发生的
                // 工具调用（模型先说明再调工具、或回答后被 Stop）也算过程，不再逐条铺开。
                const processEnd = end - 1;

                const flushBucket = () => {
                  if (bucketDescriptors.length === 0) return;
                  segments.push({
                    kind: "process",
                    keySuffix: `p${segmentSeq++}`,
                    descriptors: bucketDescriptors,
                    messageCount: bucketMessageCount,
                    toolCallCount: bucketToolCount,
                    toolSteps: bucketToolSteps,
                    refIdx: bucketRefIdx,
                    reveal: bucketReveal,
                    rangeStart: bucketRangeStart,
                    rangeEnd: bucketRangeEnd,
                  });
                  bucketDescriptors = [];
                  bucketMessageCount = 0;
                  bucketToolCount = 0;
                  bucketToolSteps = [];
                  bucketRefIdx = undefined;
                  bucketReveal = false;
                };

                for (let processIdx = processStart; processIdx <= processEnd; processIdx++) {
                  const processMessage = messages[processIdx];
                  if (processMessage.role === "custom") {
                    // 侧聊分隔线是 display:false 的结构标记：先于隐藏判断处理，否则会被当成内部消息跳过。
                    if (processMessage.customType === SIDE_BOUNDARY_MESSAGE_TYPE) {
                      flushBucket();
                      segments.push({ kind: "solo", keySuffix: `s${segmentSeq++}`, index: processIdx });
                      continue;
                    }
                    if (isHiddenCustomMessage(processMessage)) continue;
                    // 可见的自定义消息（任务回报、扩展通知）是扩展说给用户的话，不属于过程细节：
                    // 直接按原位置渲染，折进折叠段用户就看不到了。
                    flushBucket();
                    segments.push({ kind: "solo", keySuffix: `s${segmentSeq++}`, index: processIdx });
                    continue;
                  }
                  if (processMessage.role !== "assistant") {
                    // 用户手动执行的 `!` 命令直接可见（与侧聊分隔线同理）：它是一次真实操作，
                    // 折进过程详情就看不见了。工具结果不单独渲染——输出已经并入对应工具调用卡片。
                    if (processMessage.role === "bashExecution") {
                      flushBucket();
                      segments.push({ kind: "solo", keySuffix: `s${segmentSeq++}`, index: processIdx });
                    }
                    continue;
                  }
                  const message = finalViews && processIdx === finalAssistantIdx ? finalViews.process : processMessage;
                  const withNotices = processIdx !== finalAssistantIdx || !finalAnswerMessage;
                  const blocks = getDisplayableAssistantBlocks(message);
                  if (blocks.length === 0) {
                    const notices = withNotices ? getTranscriptNotices(processMessage) : [];
                    if (notices.length > 0) {
                      if (bucketDescriptors.length === 0) bucketRangeStart = processIdx;
                      bucketRangeEnd = processIdx;
                      bucketDescriptors.push({ kind: "notices", index: processIdx, notices });
                    }
                    continue;
                  }

                  // 只折思考与工具调用，非空正文与图片永远按原时间顺序直接露出。
                  let cursor = 0;
                  while (cursor < blocks.length) {
                    const isBody = isAssistantBodyBlock(blocks[cursor]);
                    let nextCursor = cursor + 1;
                    while (nextCursor < blocks.length && isAssistantBodyBlock(blocks[nextCursor]) === isBody) {
                      nextCursor += 1;
                    }
                    const isFullMessageSlice = cursor === 0 && nextCursor === blocks.length;
                    const isLastSlice = nextCursor === blocks.length;
                    const sliceBlocks = blocks.slice(cursor, nextCursor);
                    const sliceShowTimestamp = isLastSlice && (processIdx !== finalAssistantIdx || !finalAnswerMessage);
                    const sliceWithNotices = isLastSlice && withNotices;

                    if (isBody) {
                      flushBucket();
                      segments.push({
                        kind: "body",
                        keySuffix: `b${segmentSeq++}`,
                        index: processIdx,
                        message,
                        visibleBlockOffset: cursor,
                        visibleBlockLimit: nextCursor - cursor,
                        showTimestamp: sliceShowTimestamp,
                        withNotices: sliceWithNotices,
                      });
                    } else {
                      if (bucketDescriptors.length === 0) bucketRangeStart = processIdx;
                      bucketRangeEnd = processIdx;
                      bucketRefIdx ??= visibleRefIndexByMessage.get(processIdx);
                      bucketToolCount += countToolCallBlocks(sliceBlocks);
                      bucketToolSteps.push(...collectProcessTimelineSteps(sliceBlocks, toolResultsFor(processIdx), message, entryIds[processIdx]));
                      bucketMessageCount += 1;
                      bucketReveal ||= Boolean(
                        pendingSearchScroll
                        && entryIds[processIdx] === pendingSearchScroll.entryId
                        && (
                          pendingSearchScroll.blockIndex === undefined
                          || sliceBlocks.some((block) => processMessage.content.indexOf(block) === pendingSearchScroll.blockIndex)
                        )
                      );
                      bucketDescriptors.push({
                        kind: "message",
                        index: processIdx,
                        message,
                        ...(isFullMessageSlice ? {} : { visibleBlockOffset: cursor, visibleBlockLimit: nextCursor - cursor }),
                        showTimestamp: sliceShowTimestamp,
                        withNotices: sliceWithNotices,
                      });
                    }
                    cursor = nextCursor;
                  }
                }
                flushBucket();

                let lastProcessSegmentIdx = -1;
                for (let s = segments.length - 1; s >= 0; s--) {
                  const seg = segments[s];
                  if (seg.kind === "process" && seg.messageCount > 0) {
                    lastProcessSegmentIdx = s;
                    break;
                  }
                }
                const hasExposedBodySegment = segments.some((seg) => seg.kind === "body");
                // 运行中的这一轮还没结束：模型行与页脚留给末尾的流式回复，正文段不画。
                const lastBodySegmentIdx = finalAnswerMessage || isLiveTail
                  ? -1
                  : segments.findLastIndex((seg) => seg.kind === "body");
                /*
                 * 运行中的最后一段过程：折叠行照常画（和已结束的一轮一致），只在它折叠时
                 * 的行下面预览最新的思考与工具，正在做的事仍然看得见（只数已经落盘的步骤，
                 * 末尾那段流式回复自己会画）。
                 */
                const livePreview = (() => {
                  const segment = segments[lastProcessSegmentIdx];
                  if (!isLiveTail || !segment || segment.kind !== "process") return null;
                  const counts = segment.descriptors.map((entry) => {
                    if (entry.kind !== "message") return 0;
                    const blocks = getDisplayableAssistantBlocks(entry.message);
                    const from = entry.visibleBlockOffset ?? 0;
                    const to = entry.visibleBlockLimit === undefined ? blocks.length : from + entry.visibleBlockLimit;
                    return blocks.slice(from, to).filter((block) => !isAssistantBodyBlock(block)).length;
                  });
                  const preview = buildRecentItemWindow(counts, LIVE_PROCESS_ITEM_LIMIT);
                  return { segmentIndex: lastProcessSegmentIdx, offsets: preview.visibleOffsets };
                })();

                let finalAnswerRendered = false;
                const renderFinalAnswer = () => {
                  if (!finalAnswerMessage || !finalViews || finalAnswerRendered) return;
                  finalAnswerRendered = true;
                  const turnWrittenFiles = writtenFilesByFinalAssistant.get(finalAssistantIdx);
                  nodes.push(renderMessage(finalAssistantIdx, {
                    messageOverride: finalAnswerMessage,
                    writtenFiles: turnWrittenFiles ? keepWrittenFiles(finalViews, turnWrittenFiles) : undefined,
                    // 最终回答的顶层标题带标记：右侧大纲跳转靠它和预览的编号逐个对上。
                    finalAnswer: true,
                    // 整轮耗时独立放在最终答复页脚，不能与某一段过程的局部时间条混用。
                    turnDurationMs,
                    recoverTruncation: end === messages.length && !isStreaming && !hasAssistantAnswer(finalAnswerMessage),
                    // 最终回答是本轮唯一的「带模型行 + 页脚」的消息：模型名、时间和用量只在这里出现一次。
                    showModelLine: true,
                    showFooter: true,
                    hideStatus: finalHasStatus && !statusOnlyFinal,
                  }));
                };

                // 空回复的状态卡与元数据一起提前；有正文时只提状态，正文保持原时间顺序。
                if (statusOnlyFinal) renderFinalAnswer();
                else if (finalHasStatus && finalAnswerMessage) {
                  nodes.push(<AssistantMessageStatus key={`status-${messageKeys[finalAssistantIdx] ?? finalAssistantIdx}`} message={finalAnswerMessage} />);
                }
                for (let segIdx = 0; segIdx < segments.length; segIdx++) {
                  const seg = segments[segIdx];
                  // 段按消息顺序排列：跨过最终回答所在位置时先插入答复，保持原始阅读顺序。
                  const segStart = seg.kind === "process" ? seg.rangeStart : seg.index;
                  if (finalAnswerMessage && segStart > finalAssistantIdx) renderFinalAnswer();
                  if (seg.kind === "solo") {
                    nodes.push(renderMessage(seg.index, { attachRef: false, keyPrefix: `solo-${seg.keySuffix}` }));
                    continue;
                  }
                  if (seg.kind === "body") {
                    nodes.push(renderMessage(seg.index, {
                      attachRef: false,
                      keyPrefix: `body-${seg.keySuffix}`,
                      messageOverride: seg.message,
                      visibleBlockOffset: seg.visibleBlockOffset,
                      visibleBlockLimit: seg.visibleBlockLimit,
                      showTimestamp: seg.showTimestamp,
                      withNotices: seg.withNotices,
                      // 一轮只在「最后一段正文 / 最终回答」上保留模型行与页脚；
                      // 中间的过程消息不画，卡与卡之间才不会夹着一行模型名。
                      showModelLine: segIdx === lastBodySegmentIdx,
                      showFooter: segIdx === lastBodySegmentIdx,
                      tightGap: segIdx !== lastBodySegmentIdx,
                    }));
                    continue;
                  }

                  const renderProcessViews = (): ReactNode => seg.descriptors.map((entry) => {
                    if (entry.kind === "notices") {
                      return <TranscriptNoticeLines key={`process-notices-${seg.keySuffix}-${messageKeys[entry.index]}`} notices={entry.notices} />;
                    }
                    if (entry.kind === "plain") {
                      // 过程详情（思考、工具调用）不画模型行与页脚：它们属于本轮，不属于每一条消息。
                      return renderMessage(entry.index, { attachRef: false, keyPrefix: `process-${seg.keySuffix}`, showModelLine: false, showFooter: false, tightGap: true });
                    }
                    return renderMessage(entry.index, {
                      attachRef: false,
                      keyPrefix: `process-${seg.keySuffix}-${entry.visibleBlockOffset ?? 0}`,
                      messageOverride: entry.message,
                      visibleBlockOffset: entry.visibleBlockOffset,
                      visibleBlockLimit: entry.visibleBlockLimit,
                      showTimestamp: entry.showTimestamp,
                      withNotices: entry.withNotices,
                      showModelLine: false,
                      showFooter: false,
                      tightGap: true,
                    });
                  });
                  // 运行中的最后一段：折叠行下面预览最新几条过程内容（行本身仍在，可展开看全部）。
                  const previewOffsets = livePreview && segIdx === livePreview.segmentIndex ? livePreview.offsets : null;
                  const renderProcessPreview = (): ReactNode => seg.descriptors.map((entry, entryIndex) => {
                    if (entry.kind !== "message") return null;
                    return renderMessage(entry.index, {
                      attachRef: false,
                      keyPrefix: `process-preview-${seg.keySuffix}-${entry.visibleBlockOffset ?? 0}`,
                      messageOverride: entry.message,
                      visibleBlockOffset: entry.visibleBlockOffset,
                      visibleBlockLimit: entry.visibleBlockLimit,
                      showTimestamp: entry.showTimestamp,
                      withNotices: entry.withNotices,
                      hiddenProcessBlockCount: previewOffsets?.[entryIndex] ?? 0,
                      showModelLine: false,
                      showFooter: false,
                      tightGap: true,
                    });
                  });

                  if (seg.messageCount === 0) {
                    nodes.push(
                      <Fragment key={`process-only-${messageKeys[start] ?? start}-${seg.keySuffix}`}>{renderProcessViews()}</Fragment>,
                    );
                    continue;
                  }

                  const isLastProcessGroup = segIdx === lastProcessSegmentIdx;
                  // 列表最后一组、且这一组没有正文时，折叠后只剩一个折叠行：仍然保留这一行
                  // （否则整轮看起来像空的）；运行中的那一段另有 livePreview。
                  const keepsLastProcessLine = isLastProcessGroup
                    && end === messages.length
                    && !hasExposedBodySegment
                    && !collapsesProcessDetails(finalAnswerMessage);
                  const processCacheMisses = summarizeCacheMisses(messages.slice(seg.rangeStart, finalAnswerMessage && seg.rangeEnd === finalAssistantIdx ? finalAssistantIdx : seg.rangeEnd + 1));
                  // 没有工具调用、只有一条消息、也没有要露出的内容的过程不画折叠行
                  // （「1 条消息 · 耗时 1s」）。自定义消息、提示行、搜索定位所在的片段照常画，
                  // 列表末尾需要预览的那一段也不隐藏。
                  const hidesEmptyProcess = seg.toolCallCount === 0
                    && seg.messageCount <= 1
                    && !seg.reveal
                    && !keepsLastProcessLine
                    && !processCacheMisses
                    && seg.descriptors.every((entry) => entry.kind === "message"
                      && !["error", "aborted", "length"].includes(entry.message.stopReason ?? "")
                      && getTranscriptNotices(messages[entry.index]).length === 0
                      && entry.message.content.every((block) => block.type === "thinking" && !block.deferred && block.thinking.trim() === ""));
                  if (!hidesEmptyProcess) {
                    nodes.push(
                      <div
                        key={`process-group-${messageKeys[start] ?? start}-${seg.keySuffix}`}
                        ref={seg.refIdx === undefined ? undefined : (el) => { messageRefs.current[seg.refIdx!] = el; }}
                      >
                        <ProcessDetailsGroup
                          messageCount={seg.messageCount}
                          toolCallCount={seg.toolCallCount}
                          toolSteps={seg.toolSteps}
                          cacheMisses={processCacheMisses}
                          reveal={seg.reveal}
                          // 运行中的最后一段在折叠态也露出最新几条过程（见 livePreview）。
                          renderRecent={previewOffsets ? renderProcessPreview : undefined}
                          t={t}
                          renderChildren={() => <>{renderProcessViews()}</>}
                        />
                      </div>,
                    );
                  }
                }

                renderFinalAnswer();
                if (!finalAnswerMessage && !isLiveTail && turnDurationMs !== undefined) {
                  nodes.push(<div key={`turn-duration-${messageKeys[start] ?? start}`} style={{ color: "var(--text-muted)", fontSize: 11, textAlign: "right" }}>{t("chat.turnDuration", { time: formatTurnDuration(turnDurationMs) })}</div>);
                }
                // 运行中：流式回复跟在整轮之后，模型行与页脚留在它身上。
                const streamingReply = isLiveTail ? renderStreamingMessage() : null;
                if (streamingReply) nodes.push(<Fragment key={`streaming-${messageKeys[start] ?? start}`}>{streamingReply}</Fragment>);
                return finish();
              };

              const boundedVisibleCount = Math.min(visibleCount, MAX_MOUNTED_HISTORY_GROUPS);
              const offset = renderWindow.key === renderWindowKey ? renderWindow.offset : 0;
              const endIndex = Math.max(0, groups.length - Math.min(offset, groups.length));
              const window = getVisibleRenderWindow(endIndex, boundedVisibleCount);
              // 运行中的单轮会话可能包含超过一页的工具消息。必须连同该轮锚点一起渲染，
              // 否则定位引用会被分页裁掉，恢复会话时只能滚进底部预留的空白区域。
              const startIndex = liveTailStartIndex === null
                ? window.startIndex
                : Math.min(window.startIndex, liveTailStartIndex);
              const boundedStartIndex = Math.max(0, endIndex - MAX_MOUNTED_HISTORY_GROUPS, startIndex);
              const entryGroups = new Map<string, number>();
              groups.forEach((group, groupIndex) => {
                for (let index = group.start; index < group.end; index++) {
                  const entryId = entryIds[index];
                  if (entryId) entryGroups.set(entryId, groupIndex);
                }
              });
              historyGroupWindowRef.current = { start: boundedStartIndex, end: endIndex, total: groups.length, entryGroups };
              const hasMore = boundedStartIndex > 0 || hasEarlierMessages;
              return (
                <>
                  {hasMore && (
                     <div ref={setSentinel} className="py-3 text-center text-xs text-text-muted">
                       {loadingEarlierMessages
                         ? t("i18n.loading")
                         : earlierPageFailed
                           ? <button type="button" onClick={retryEarlierMessages} style={{ cursor: "pointer", textDecoration: "underline", color: "inherit" }}>{t("chat.loadEarlierFailed")}</button>
                           : t("chat.loadEarlier", { count: boundedStartIndex })}
                    </div>
                  )}
                  <div ref={attachTranscriptRows} className="transcript-rows">
                    {taskReturnRuns(taskReturnByGroup, boundedStartIndex, endIndex).map((run) => {
                      if (!taskReturnByGroup[run.start]) return renderGroup(groups[run.start]);
                      const latest = run.end - 1;
                      if (latest === run.start) return renderTaskTurn(latest);
                      let failedCount = 0;
                      let revealToken: unknown;
                      for (let index = run.start; index < latest; index++) {
                        const info = taskReturnByGroup[index];
                        if (info && isTaskReturnFailure(info)) failedCount += 1;
                        revealToken ??= groupRevealToken(groups[index]);
                      }
                      return (
                        <TaskReturnRun
                          key={`task-run-${renderWindowKey}-${messageKeys[groups[run.start].start] ?? run.start}`}
                          earlierCount={latest - run.start}
                          failedCount={failedCount}
                          revealToken={revealToken}
                          renderEarlier={() => groups.slice(run.start, latest).map((_group, offset) => renderTaskTurn(run.start + offset))}
                          renderLatest={() => renderTaskTurn(latest)}
                          t={t}
                        />
                      );
                    })}
                  </div>
                  {endIndex < groups.length && <div ref={endSentinelRef} className="py-3 text-center text-xs text-text-muted">{t("chat.jumpToLatest")}</div>}
                  {liveTailStartIndex === null && endIndex === groups.length && renderStreamingMessage()}
                </>
              );
            })()}

            {(agentRunning || isCompacting) && !hasStreamingContent && (agentPhase || isCompacting) && (
              <div className="break-words py-2 text-[13px] text-text-muted">
                <span className="animate-[pulse_1.5s_infinite]">{phaseLabel(agentPhase, t, isCompacting, (queuedMessages?.steering.length ?? 0) + (queuedMessages?.followUp.length ?? 0), runningCommands[0])}</span>
                {(() => {
                  // pi 不给扩展命令中止信号：Stop 停不了，只能说清怎么取消（见 phaseHint）。
                  const hint = phaseHint(agentPhase, t, runningCommands[0]);
                  return hint ? <div className="mt-1 text-[11.5px] text-text-dim">{hint}</div> : null;
                })()}
              </div>
            )}

            {bashRunning && !pendingBash && (
              <div className="py-2 text-[13px] text-text-muted">
                 <span className="animate-[pulse_1.5s_infinite]">{t("chat.runningCommand")}</span>
              </div>
            )}

            {pendingBash && (
              <MessageView
                message={{
                  role: "bashExecution",
                  command: pendingBash.command,
                  output: "",
                  ...pendingBash.result,
                  excludeFromContext: pendingBash.excludeFromContext,
                  // Its own card: a later command's does not open because this one was opened.
                  timestamp: pendingBash.startedAt,
                  isPartial: !pendingBash.result,
                } as BashExecutionMessage}
                sessionId={session?.id ?? sessionIdRef.current ?? undefined}
              />
            )}
            {pendingBash?.liveOutput && !pendingBash.result && (
              // Its last lines while it runs, at most as many rows once wrapped, as pi's
              // TUI previews a command: the box keeps the bottom rows, a long line's end.
              <div
                aria-live="off"
                className="rounded-md border border-border px-2.5 py-1.5 font-mono text-[12px] leading-[1.45] text-text-muted"
                style={{ marginTop: -2, background: "var(--tool-bg)" }}
              >
                <pre
                  className="m-0 flex flex-col justify-end overflow-hidden whitespace-pre-wrap break-words"
                  style={{ maxHeight: `${LIVE_OUTPUT_PREVIEW_LINES * 1.45}em` }}
                >
                  <span>{liveOutputPreview(pendingBash.liveOutput)}</span>
                </pre>
              </div>
            )}

            </div>
          </div>
        </div>
        {!pendingScrollRestore && !isFollowingLatest && !isNearBottomLatest && (
          <ChatScrollFollowButton
            isMobile={isMobile}
            label={t("chat.jumpToLatest")}
            onClick={() => scrollToLatest("smooth")}
          />
        )}
        {isMobile
          ? mobileOutline?.open && renderMinimap({ variant: "sheet", onClose: mobileOutline.onClose })
          // 空会话里大纲本来就不显示，不必为它拉一次 chunk。
          : pendingScrollRestore || messages.length === 0 ? null : renderMinimap({})}
      </div>

      {quoteSelectionEnabled && quotedSelection && createPortal(
        <div
          ref={quotePopoverRef}
          role={quoteInputOpen ? "dialog" : "toolbar"}
          aria-label={t(quoteInputOpen ? "chat.newQuoteChat" : "chat.selectionActions")}
          style={{
            position: "fixed",
            top: quotedSelection.top,
            left: quotedSelection.left,
            zIndex: 260,
            display: "flex",
            flexWrap: "wrap",
            gap: 3,
            width: quoteInputOpen ? "min(420px, calc(100vw - 16px))" : undefined,
            maxWidth: "calc(100vw - 16px)",
            maxHeight: "calc(var(--app-viewport-height, 100dvh) - 16px)",
            overflowY: "auto",
            padding: quoteInputOpen ? 12 : 3,
            border: "1px solid var(--border)",
            borderRadius: 6,
            background: "var(--bg)",
            boxShadow: "0 2px 10px rgba(0,0,0,0.12)",
          }}
        >
          {quoteInputOpen ? (
            <fieldset
              disabled={quoteSubmitting}
              aria-busy={quoteSubmitting}
              style={{ width: "100%", minWidth: 0, margin: 0, padding: 0, border: "none", display: "flex", flexDirection: "column", gap: 10 }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ flex: 1, minWidth: 0, fontSize: 12, fontWeight: 600 }}>{t("chat.askInSideChat")}</span>
                <button type="button" className="file-viewer-icon-button" title={t("i18n.close")} aria-label={t("i18n.close")} disabled={quoteSubmitting} onClick={closeQuotedSelection} style={{ border: "none" }}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
                </button>
              </div>
              <ChatInput
                ref={quoteChatInputRef}
                compact
                onSend={askSelectionInSideChat}
                onAbort={closeQuotedSelection}
                isStreaming={false}
                modelState={modelState}
                modelActions={modelActions}
              />
              {quoteError && <div role="alert" style={{ color: "#dc2626", fontSize: 12, overflowWrap: "anywhere" }}>{quoteError}</div>}
            </fieldset>
          ) : <>
          <button
            type="button"
            className="file-viewer-icon-button"
            title={t("chat.quoteSelection")}
            aria-label={t("chat.quoteSelection")}
            onPointerDown={(event) => event.preventDefault()}
            onClick={quoteSelectionHere}
            style={{ width: "auto", height: 35, flex: "0 0 auto", gap: 5, padding: "0 10px", border: "none", fontSize: 12, fontWeight: 500 }}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z" />
              <path d="M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z" />
            </svg>
            <span>{t("chat.quoteSelection")}</span>
          </button>
          {onSideSession && !isHiddenRelation(session?.relation) && (
            <button
              type="button"
              className="file-viewer-icon-button"
              title={t("chat.askInSideChat")}
              aria-label={t("chat.askInSideChat")}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => { setQuoteInputOpen(true); window.getSelection()?.removeAllRanges(); }}
              style={{ width: "auto", height: 35, flex: "0 0 auto", gap: 5, padding: "0 10px", border: "none", fontSize: 12, fontWeight: 500 }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M21 12a8 8 0 0 1-8 8H5.5a2 2 0 0 1-1.4-3.4A8 8 0 1 1 21 12z" />
              </svg>
              <span>{t("chat.askInSideChat")}</span>
            </button>
          )}
          </>}
        </div>,
        document.body,
      )}

      <div className="chat-main-pane relative flex min-h-0 flex-col">
        <div
          style={{
            padding: `0 ${CHAT_COLUMN_PADDING}px`,
            paddingLeft: isMobile ? CHAT_COLUMN_PADDING : CHAT_MINIMAP_LEFT_PADDING,
          }}
        >
          <div style={{ maxWidth: "var(--chat-content-max-width, 820px)", margin: "0 auto" }}>
            {detachedSubagentStatuses.length > 0 && (
              <DetachedSubagentStatusPanel statuses={detachedSubagentStatuses} t={t} />
            )}
          </div>
        </div>
        <div className="relative">
          {askDialogElement}
          {chatInputElement}
        </div>
      </div>
      <ExtensionStatusBar
        isMobile={isMobile}
        statuses={extensionStatuses}
        widgets={displayExtensionWidgets}
        onCommand={handleSend}
        commandsDisabled={sessionBusy}
        leading={(
          <DevServersShelf
            cwd={messageCwd}
            sessionId={session?.id}
            onOpenPreview={onOpenServerPreview}
            sharedDevServers={panel ? undefined : sharedDevServers}
            sharedScheduled={panel ? undefined : sharedScheduled}
            sharedBackground={panel ? undefined : sharedBackground}
          />
        )}
      />
      </>
      )}
      {forkPickerOpen && (
        <LazyDirectoryPicker
          busy={forkPickerBusy}
          error={forkPickerError}
          onCancel={() => {
            setForkPickerOpen(false);
            setForkPickerError(null);
          }}
          onSelect={(path) => void handleForkPick(path)}
        />
      )}
    </div>
  );
});

function SideChatDivider() {
  const { t } = useI18n();
  return (
    // Bottom margin only: the row above keeps its own gap (useSkipOffscreenRows).
    <div role="separator" className="mb-4 flex items-center gap-3 text-xs" style={{ color: "var(--text-dim)" }}>
      <span className="h-px flex-1" style={{ background: "var(--border)" }} />
      <span>{t("sideChat.divider")}</span>
      <span className="h-px flex-1" style={{ background: "var(--border)" }} />
    </div>
  );
}


type ExtensionDialogRequest = Extract<ExtensionUiRequest, { method: "confirm" | "input" | "editor" }>;

/** An extension marks a secret prompt by prefixing the placeholder with NUL (RPC input has no other field for it). */
const SECRET_INPUT_MARKER = "\u0000";



function ExtensionDialog({
  request,
  onRespond,
  onCollapse,
  collapsed,
}: {
  request: ExtensionDialogRequest;
  /** 排在后面的同类请求由服务端按序下发，答完这条才轮到下一条。 */
  onRespond: (request: ExtensionDialogRequest, response: { value: string } | { confirmed: boolean } | { cancelled: true }) => void;
  onCollapse: () => void;
  /** 卡片在浮层里只是被隐藏：展开回来要把焦点还给输入框。 */
  collapsed: boolean;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const [value, setValue] = useState(request.method === "editor" ? request.prefill ?? "" : "");
  const [now, setNow] = useState(() => Date.now());
  const remainingSeconds = request.expiresAt === undefined
    ? null
    : Math.max(0, Math.ceil((request.expiresAt - now) / 1000));
  const secret = request.method === "input" && request.placeholder?.startsWith(SECRET_INPUT_MARKER);

  useEffect(() => {
    setValue(request.method === "editor" ? request.prefill ?? "" : "");
  }, [request]);

  useEffect(() => {
    if (request.expiresAt === undefined) return;
    // The server closes expired requests via extension_ui_closed.
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [request.expiresAt]);

  // 收起时卡片只是隐藏、不卸载；展开回来把焦点还给输入框，接着打就是继续填。
  useEffect(() => {
    if (collapsed || request.method === "confirm") return;
    (request.method === "editor" ? editorRef.current : inputRef.current)?.focus();
  }, [collapsed, request.method]);

  const submitValue = () => {
    if (request.method === "confirm") {
      onRespond(request, { confirmed: true });
    } else {
      onRespond(request, { value });
    }
  };
  const cancel = () => onRespond(request, { cancelled: true });

  return (
    <ExtensionCard
      ariaLabel={stripAnsi(request.title)}
      pill={t("chat.extensionRequest")}
      meta={remainingSeconds !== null ? (
        <span className="extension-card-meta">{t("chat.extensionExpiresIn", { seconds: remainingSeconds })}</span>
      ) : undefined}
      onCollapse={onCollapse}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }}
      footer={(
        <>
          <button type="button" autoFocus={request.method === "confirm"} onClick={cancel}>{t("chat.cancel")}</button>
          <div>
            <button type="button" className="is-primary" onClick={submitValue}>
              {request.method === "confirm" ? t("chat.confirm") : t("chat.submit")}
            </button>
          </div>
        </>
      )}
    >
      {/* pi 的 TUI 原样显示 title（含换行）：select/input/editor 没有独立的 message 字段，
          多行说明都写在 title 里。 */}
      <h2>{stripAnsi(request.title)}</h2>
      {request.method === "confirm" && <MarkdownBody>{stripAnsi(request.message)}</MarkdownBody>}
      {request.method === "input" && (
        <input
          ref={inputRef}
          autoFocus
          className="ask-questionnaire-field"
          type={secret ? "password" : "text"}
          autoComplete={secret ? "new-password" : undefined}
          spellCheck={secret ? false : undefined}
          value={value}
          placeholder={request.placeholder?.replace(SECRET_INPUT_MARKER, "")}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) submitValue();
          }}
        />
      )}
      {request.method === "editor" && (
        <textarea
          ref={editorRef}
          autoFocus
          className="ask-questionnaire-field is-editor"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) submitValue();
          }}
        />
      )}
    </ExtensionCard>
  );
}

type ExtensionCustomRequest = Extract<ExtensionUiRequest, { method: "custom" }>;

function renderAnsiLine(line: string, keyPrefix: string): ReactNode[] {
  return parseAnsiLine(line).map((segment, index) => (
    Object.keys(segment.style).length > 0
      ? <span key={`${keyPrefix}-${index}`} style={segment.style}>{segment.text}</span>
      : segment.text
  ));
}

function ExtensionCustomPanel({
  request,
  onInput,
  onCollapse,
  collapsed,
}: {
  request: ExtensionCustomRequest;
  onInput: (request: ExtensionCustomRequest, data: string) => void;
  onCollapse: () => void;
  /** 收起时卡片只是隐藏、不卸载：展开回来要把键盘焦点还给面板。 */
  collapsed: boolean;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const displayLines = normalizeCustomPanelLines(request.lines);
  // A phone's soft keyboard has no arrows or Esc, which most panels navigate with.
  // The panel is keyed by its request, so a pending CTRL or ALT ends with it.
  const showExtraKeys = useTerminalExtraKeysVisible();
  const { modifiers, consumeModifiers, toggleModifier } = useTerminalModifiers();
  const sendTyped = (data: string) => onInput(request, applyTerminalModifiers(data, consumeModifiers()));
  // pi's TUI never turns on application cursor mode, so the terminal it runs in sends
  // CSI arrows (`ESC [ A`), as a hardware arrow key does here (toTerminalKeyData).
  const sendExtraKey = (key: TerminalExtraKey) => onInput(request, terminalExtraKeySequence(key, consumeModifiers(), false));

  // 补回被收起时夺走的焦点：面板靠隐藏的 textarea 收键盘，没有焦点就敲不进命令。
  useEffect(() => {
    if (!collapsed) inputRef.current?.focus();
  }, [collapsed]);

  return (
    // 终端式面板：扩展自己画好整块字符画，这里只给同一张请求卡的外壳与按键通道。
    <ExtensionCard
      ariaLabel={t("chat.extensionPanel")}
      pill={t("chat.extensionPanel")}
      className="extension-custom-panel"
      wide
      flushBody
      onCollapse={onCollapse}
      onStop={() => onInput(request, "\x03")}
      stopLabel={t("chat.close")}
    >
      <div
        className="extension-card-terminal"
        onClick={(event) => {
          if (!(event.target as HTMLElement).closest("button")) inputRef.current?.focus();
        }}
      >
        <textarea
          ref={inputRef}
          aria-label={t("chat.extensionInput")}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          onKeyDown={(event) => {
            if (composingRef.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            const data = toTerminalKeyData(event);
            if (!data) return;
            event.preventDefault();
            event.stopPropagation();
            sendTyped(data);
          }}
          onInput={(event) => {
            if (composingRef.current || event.nativeEvent.isComposing) return;
            const text = event.currentTarget.value;
            event.currentTarget.value = "";
            if (text) sendTyped(text);
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            const input = event.currentTarget;
            queueMicrotask(() => {
              const text = input.value;
              input.value = "";
              if (text) sendTyped(text);
            });
          }}
          onPaste={(event) => {
            event.preventDefault();
            const text = event.clipboardData.getData("text");
            if (text) sendTyped(asBracketedPaste(text));
          }}
          style={{
            position: "absolute",
            width: 1,
            height: 1,
            padding: 0,
            border: 0,
            opacity: 0,
            pointerEvents: "none",
          }}
        />
        <pre>
          {(displayLines.length ? displayLines : [""]).map((line, index, allLines) => (
            <Fragment key={index}>
              {renderAnsiLine(line, `line-${index}`)}
              {index < allLines.length - 1 ? "\n" : null}
            </Fragment>
          ))}
        </pre>
        {showExtraKeys && <TerminalExtraKeys modifiers={modifiers} onKey={sendExtraKey} onToggleModifier={toggleModifier} />}
      </div>
    </ExtensionCard>
  );
}

