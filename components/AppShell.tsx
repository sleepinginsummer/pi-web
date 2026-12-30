"use client";

import { useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo } from "react";
import { flushSync } from "react-dom";
import { useRouter, useSearchParams } from "next/navigation";
import { useGlobalKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { OpenSessionContext } from "./open-session-context";
import { SessionSidebar } from "./SessionSidebar";
import { ChatWindow } from "./ChatWindow";
import type { ChatReadingPosition } from "@/lib/chat-scroll-position";
import { TabBar, type Tab } from "./TabBar";
import { movePanelTab, orderPanelTabs } from "@/lib/panel-tab-order";
import { retargetFileTabId } from "./file-tab-state";
import dynamic from "next/dynamic";
import { ProjectTrustDialog } from "./ProjectTrustDialog";
import { AppTopBar } from "./AppTopBar";
import { SessionChatPanel } from "./SessionChatPanel";
import { createSideChat, deleteSideChat } from "@/lib/side-chat-client";
import { sideChatHit } from "@/lib/session-search-hit";
import { agentOverlayTabId, boardOverlayTabId, serverOverlayTabId, type OverlayTab } from "./overlay-tabs";
import { newTerminalTab, nextTerminalNumber, restoreTerminalTabs, terminalTabLabel, TERMINAL_TABS_KEY, type TerminalTab } from "./terminal-tab-state";
import { appendSideTab, restoreSideTabs, sideTabsKey } from "./side-tab-state";
import { useFontPreferences } from "@/hooks/useFontPreferences";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useTheme } from "@/hooks/useTheme";
import { useViewportHeight } from "@/hooks/useViewportHeight";
import { useResizablePanel } from "@/hooks/useResizablePanel";
import { useFilePanel } from "@/hooks/useFilePanel";
import { endFileDraft, hasUnsavedFileDraft } from "@/lib/file-drafts";
import { useTopPanel, type TopPanel } from "@/hooks/useTopPanel";
import { useSessionNavigation } from "@/hooks/useSessionNavigation";
import { useProjectTrust } from "@/hooks/useProjectTrust";
import { useSessionPresentation } from "@/hooks/useSessionPresentation";
import { useSessionAutoName } from "@/hooks/useSessionAutoName";
import { useWorktreeState } from "@/hooks/useWorktreeState";
import { planNewSessionDirectory } from "@/lib/worktree-client";
import { useSessionNotifications } from "@/hooks/useSessionNotifications";
import { useBackToClose } from "@/hooks/useBackToClose";
import { useRunningSessions } from "@/hooks/useRunningSessions";
import { useRunningSessionTransitions } from "@/hooks/useRunningSessionTransitions";
import { useBackgroundCompletionNotifications } from "@/hooks/useBackgroundCompletionNotifications";
import { useSessionListRefreshCoordinator } from "@/hooks/useSessionListRefreshCoordinator";
import { FloatingSessionNotifications } from "./FloatingSessionNotifications";
import { useGlobalAttentionNotifications } from "@/hooks/useGlobalAttentionNotifications";
import { openNotificationTarget } from "@/lib/notification-navigation";
import { getFileName, normalizeFilePathSlashes } from "@/lib/file-paths";
import { buildAtMentionText, buildAtMentionsText, buildFileLineMentionText } from "@/lib/file-fuzzy";
import { errorMessage } from "@/lib/errors";
import type { FileLinkTarget } from "@/lib/file-links";
import { getInitialNavigation, linkedSessionId, withTabOpen } from "@/lib/initial-navigation";
import { getTabOpen } from "@/lib/tab-session";
import { clearDraft } from "@/lib/draft-store";
import {
  getDefaultRightPanelWidth,
  getRightPanelMaxWidth,
  getSidebarMaxWidth,
  RIGHT_PANEL_FALLBACK_WIDTH,
  RIGHT_PANEL_MAX_WIDTH,
  RIGHT_PANEL_MIN_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from "@/lib/panel-layout";
import { DEFAULT_PENDING_NEW_SESSION_CONTROL, type PendingNewSessionControl } from "@/lib/pending-new-session";
import type { ChatInputHandle } from "./ChatInput";
import { AgentMiniStrip } from "./AgentMiniStrip";
import { getLastSettingsSection, type SettingsSection } from "@/lib/settings-navigation";
import { getAgentStripMembers, getAgentsBadge, getForkOrigin, getSessionFamily, isHiddenRelation } from "@/lib/session-family";
import { focusIfLost } from "@/lib/stacked-dialog";
import { startPageVisibilityTracking } from "@/lib/page-debug";
import type { DebugClientSession } from "@/lib/debug-types";
import type { SessionInfo, WorktreeInfo } from "@/lib/types";
import { PRESET_READ_ONLY, type ToolEntry } from "@/lib/tool-presets";
import { loadAgentStripLocked, saveAgentStripLocked } from "@/lib/agent-strip-lock";
import { LazyDirectoryPicker, LazyToolSettingsDialog } from "./lazy";

async function validateSessionDirectory(cwd: string, signal?: AbortSignal) {
  const response = await fetch("/api/cwd/validate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd }),
    signal,
  });
  const data = await response.json().catch(() => ({})) as { cwd?: string; error?: string };
  if (!response.ok || !data.cwd) throw new Error(data.error ?? `HTTP ${response.status}`);
  return data.cwd;
}
// 这些面板只有打开后才挂载，避免把终端和设置表单放进首屏依赖。
// 为弹层和文件预览各自建立 Suspense 边界。首次加载不能隐藏整个工作区，
// 否则 React 恢复时会重复执行侧栏行高测量和终端恢复。
const AppTopPanels = dynamic(() => import("./AppTopPanels").then((module) => module.AppTopPanels), { loading: () => null });
const TerminalPanel = dynamic(() => import("./TerminalPanel").then((module) => module.TerminalPanel), { ssr: false });
const SettingsPanel = dynamic(() => import("./SettingsPanel").then((module) => module.SettingsPanel));
const DebugPanel = dynamic(() => import("./DebugPanel").then((module) => module.DebugPanelWithBoundary));
const FileViewer = dynamic(() => import("./FileViewer").then((module) => module.FileViewer), { loading: () => null });
const SubagentViewer = dynamic(() => import("./SubagentViewer").then((module) => module.SubagentViewer));
const DevServerViewer = dynamic(() => import("./DevServerViewer").then((module) => module.DevServerViewer));
const TeamBoardViewer = dynamic(() => import("./TeamBoardViewer").then((module) => module.TeamBoardViewer));

// pi 内置工具中从不改动文件的那些；其他工具都可能写文件（#1144）。
const READ_ONLY_TOOL_NAMES = new Set<string>(PRESET_READ_ONLY);
const TOOL_END_REFRESH_MS = 1000;
const EMPTY_WORKTREES: WorktreeInfo[] = [];

export function AppShell() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [initialNavigation, setInitialNavigation] = useState(() => getInitialNavigation(searchParams ?? new URLSearchParams()));
  const { locale, t: translate } = useI18n();
  const isMobile = useIsMobile();
  // 主题订阅必须挂在应用根部并全程存活：只有 useTheme 被挂载时才会监听系统配色变化，
  // 否则跟随系统的页面在系统切换深浅色后不会更新 data-theme，代码块等背景会停留在旧主题。
  useTheme();
  // 未打开设置与输入框时也要恢复自定义字体。
  useFontPreferences();
  const [initialCwdStatus, setInitialCwdStatus] = useState<"idle" | "validating" | "ready" | "error">(
    () => initialNavigation.requestedCwd ? "validating" : "idle",
  );
  const [initialCwdError, setInitialCwdError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [explorerRefreshKey, setExplorerRefreshKey] = useState(0);
  const [settingsSection, setSettingsSection] = useState<SettingsSection | null>(null);
  // 顶栏「工具设置」：扩展工具的模型/思考强度（目前是 /review），写在扩展自己的配置里。
  const [toolSettingsOpen, setToolSettingsOpen] = useState(false);
  const [modelsRefreshKey, setModelsRefreshKey] = useState(0);
  const [sessionCatalog, setSessionCatalog] = useState<SessionInfo[]>([]);
  const [quoteSelectionEnabled, setQuoteSelectionEnabled] = useState(false);
  const [pendingQuotePrompt, setPendingQuotePrompt] = useState<{ sessionId: string; text: string } | null>(null);
  const handleInitialQuotePromptConsumed = useCallback((sessionId: string, prompt: string) => {
    setPendingQuotePrompt((current) => (
      current?.sessionId === sessionId && current.text === prompt ? null : current
    ));
  }, []);
  const sessionScrollPositionsRef = useRef(new Map<string, ChatReadingPosition>());
  const handleSessionScrollPositionChange = useCallback((sessionId: string, position: ChatReadingPosition) => {
    sessionScrollPositionsRef.current.set(sessionId, position);
  }, []);
  const [searchTarget, setSearchTarget] = useState<{ sessionId: string; entryId: string; blockIndex?: number } | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(() => !initialNavigation.sidebarCollapsed);
  /** 移动端大纲抽屉：按会话 id 记，切会话自然关闭。 */
  const [mobileOutlineSessionId, setMobileOutlineSessionId] = useState<string | null>(null);
  // 工作区仍由聊天拥有状态和轮询，只把移动端入口渲染到顶栏槽位。
  const [mobileWorkspaceTarget, setMobileWorkspaceTarget] = useState<HTMLDivElement | null>(null);
  const [agentStripLocked, setAgentStripLocked] = useState(false);
  useEffect(() => setAgentStripLocked(loadAgentStripLocked()), []);
  const toggleAgentStripLock = useCallback(() => {
    const locked = !agentStripLocked;
    setAgentStripLocked(locked);
    saveAgentStripLocked(locked);
  }, [agentStripLocked]);
  const desktopSidebarOpenRef = useRef(!initialNavigation.sidebarCollapsed);
  const [terminalTabs, setTerminalTabs] = useState<TerminalTab[]>([]);
  const [activeTerminalTabId, setActiveTerminalTabId] = useState<string | null>(null);
  const [terminalsRestored, setTerminalsRestored] = useState(false);
  // 子代理与开发服务器预览标签与文件、终端标签并列；激活时覆盖文件标签，切换项目时随旧项目一起丢弃。
  const [overlayTabs, setOverlayTabs] = useState<OverlayTab[]>([]);
  // The plain Settings button opens a phone's Settings on its list of sections; shortcuts open theirs.
  const [settingsOpenAtHome, setSettingsOpenAtHome] = useState(false);
  // `/side <prompt>`: the text that seeds the side chat's composer, until its panel consumes it.
  const [sideChatPrompts, setSideChatPrompts] = useState<Record<string, string>>({});
  // Sessions that finished while the tab was out of sight (#1484): the favicon keeps their
  // badge until the tab is opened again; never persisted, never dotted.
  const [hiddenFinishedSessionIds, setHiddenFinishedSessionIds] = useState<Set<string>>(new Set());
  const [activeOverlayTabId, setActiveOverlayTabId] = useState<string | null>(null);
  const closeMobileSidebar = useCallback(() => setSidebarOpen(false), []);

  useEffect(() => {
    try {
      setQuoteSelectionEnabled(localStorage.getItem("pi-quote-selection-enabled") === "true");
    } catch {
      // 浏览器存储不可用时保留当前页面状态。
    }
  }, []);

  const handleQuoteSelectionChange = useCallback((enabled: boolean) => {
    setQuoteSelectionEnabled(enabled);
    try {
      localStorage.setItem("pi-quote-selection-enabled", String(enabled));
    } catch {
      // 浏览器存储不可用时保留当前页面状态。
    }
  }, []);
  const {
    activateTab: activatePanelTab,
    activeTabId: activeFileTabId,
    clear: clearFileTabs,
    close: closeFilePanel,
    closeTab: closeFileTab,
    dropEntry: dropFileEntry,
    isOpen: rightPanelOpen,
    open: openFilePanel,
    openFile: openFileTab,
    retargetEntry: retargetFileEntry,
    saveViewerState: saveFileViewerStateForTab,
    selectTab: selectFileTab,
    switchWorkspace: switchFileWorkspaceTabs,
    tabs: fileTabs,
    workspaceGeneration: fileWorkspaceGeneration,
  } = useFilePanel({ isMobile, onMobileOpen: closeMobileSidebar });
  useBackToClose(isMobile && sidebarOpen && !settingsSection, closeMobileSidebar);
  useBackToClose(isMobile && rightPanelOpen && !settingsSection, closeFilePanel);
  const handleOpenFile = useCallback((
    filePath: string,
    fileName: string,
    options?: { sourceSessionId?: string | null; modeHint?: "diff"; page?: number; target?: FileLinkTarget | number },
  ) => {
    setActiveTerminalTabId(null);
    setActiveOverlayTabId(null);
    // Windows 变更列表返回反斜杠，统一为文件树路径以便移动、删除和草稿复用。
    openFileTab(normalizeFilePathSlashes(filePath), fileName, options);
  }, [openFileTab]);
  const toggleFilePanel = useCallback(() => {
    if (rightPanelOpen) {
      closeFilePanel();
      return;
    }
    if (fileTabs.length > 0 || terminalTabs.length > 0 || overlayTabs.length > 0) openFilePanel();
  }, [closeFilePanel, fileTabs.length, openFilePanel, overlayTabs.length, rightPanelOpen, terminalTabs.length]);
  const [panelTabOrder, setPanelTabOrder] = useState<string[]>([]);
  const panelTabs: Tab[] = orderPanelTabs([...fileTabs, ...terminalTabs.map((tab) => ({
    id: tab.id,
    label: terminalTabLabel(tab, getFileName(tab.cwd) || tab.cwd),
    filePath: tab.cwd,
    kind: "terminal" as const,
    closing: Boolean(tab.closing),
  })), ...overlayTabs.map((tab) => ({
    id: tab.id,
    label: tab.label,
    filePath: tab.kind === "agent" ? tab.sessionId : tab.kind === "server" ? tab.serverId : tab.teamId,
    kind: tab.kind === "agent" && tab.side ? "side" as const : tab.kind,
  }))], panelTabOrder);
  // A closed tab leaves the saved order, so reopening it appends it like any new tab.
  // 文件名允许换行，不能拿换行符分隔标签 ID。
  const panelTabIds = JSON.stringify(panelTabs.map((tab) => tab.id));
  useEffect(() => {
    const open = new Set<string>(JSON.parse(panelTabIds));
    setPanelTabOrder((order) => order.every((id) => open.has(id)) ? order : order.filter((id) => open.has(id)));
  }, [panelTabIds]);
  const activePanelTabId = activeTerminalTabId ?? activeOverlayTabId ?? activeFileTabId;
  const activeOverlayTab = activeTerminalTabId === null && activeOverlayTabId
    ? overlayTabs.find((tab) => tab.id === activeOverlayTabId) ?? null
    : null;
  const handleSelectPanelTab = useCallback((tabId: string) => {
    if (terminalTabs.some((tab) => tab.id === tabId)) {
      setActiveTerminalTabId(tabId);
      setActiveOverlayTabId(null);
      activatePanelTab(tabId);
      return;
    }
    if (overlayTabs.some((tab) => tab.id === tabId)) {
      setActiveTerminalTabId(null);
      setActiveOverlayTabId(tabId);
      openFilePanel();
      return;
    }
    setActiveTerminalTabId(null);
    setActiveOverlayTabId(null);
    selectFileTab(tabId);
  }, [activatePanelTab, openFilePanel, overlayTabs, selectFileTab, terminalTabs]);
  const handleFileViewerStateChange = useCallback((generation: number, tabId: string, viewerRevision: number, viewerState: import("@/lib/file-viewer-state").FileViewerState) => {
    saveFileViewerStateForTab(generation, tabId, viewerRevision, viewerState);
  }, [saveFileViewerStateForTab]);

  useLayoutEffect(() => {
    // 懒加载面板完成后，Suspense 会重新执行布局副作用。只在首次挂载时
    // 恢复终端，否则存储里尚未更新的 activeId 会盖掉刚选中的文件。
    if (terminalsRestored) return;
    try {
      const saved = restoreTerminalTabs(window.sessionStorage.getItem(TERMINAL_TABS_KEY));
      setTerminalTabs(saved.tabs);
      if (saved.activeId) {
        setActiveTerminalTabId(saved.activeId);
        activatePanelTab(saved.activeId);
        if (!saved.open) closeFilePanel();
      }
    } catch { /* sessionStorage 不可用时跳过恢复。 */ }
    setTerminalsRestored(true);
  }, [activatePanelTab, closeFilePanel, terminalsRestored]);

  useEffect(() => {
    if (!terminalsRestored) return;
    try {
      window.sessionStorage.setItem(TERMINAL_TABS_KEY, JSON.stringify({
        tabs: terminalTabs.map(({ id, cwd, n }) => ({ id, cwd, n })),
        activeId: activeTerminalTabId,
        open: rightPanelOpen,
      }));
    } catch { /* sessionStorage 不可用不影响终端运行。 */ }
  }, [activeTerminalTabId, rightPanelOpen, terminalTabs, terminalsRestored]);
  const {
    activePanel: activeTopPanel,
    close: closeTopPanel,
    closeDebug: closeDebugPanelState,
    open: openTopPanel,
    position: topPanelPos,
    toggle: toggleTopPanel,
    topBarRef,
  } = useTopPanel({ isMobile, onMobileOpen: closeMobileSidebar });
  const [mobileSidebarReady, setMobileSidebarReady] = useState(false);
  useViewportHeight();
  const sidebarWidthRef = useRef(SIDEBAR_DEFAULT_WIDTH);
  const rightPanelWidthRef = useRef(RIGHT_PANEL_FALLBACK_WIDTH);
  const getResponsiveRightPanelWidth = useCallback(
    () => typeof window === "undefined"
      ? RIGHT_PANEL_FALLBACK_WIDTH
      : getDefaultRightPanelWidth(window.innerWidth),
    [],
  );
  const getResponsiveSidebarMaxWidth = useCallback(
    () => typeof window === "undefined"
      ? SIDEBAR_MAX_WIDTH
      : getSidebarMaxWidth({
        viewportWidth: window.innerWidth,
        rightPanelOpen,
        rightPanelWidth: rightPanelWidthRef.current,
      }),
    [rightPanelOpen],
  );
  const getResponsiveRightPanelMaxWidth = useCallback(
    () => typeof window === "undefined"
      ? RIGHT_PANEL_MAX_WIDTH
      : getRightPanelMaxWidth({
        viewportWidth: window.innerWidth,
        sidebarOpen,
        sidebarWidth: sidebarWidthRef.current,
      }),
    [sidebarOpen],
  );
  const sidebarResizer = useResizablePanel({
    ariaLabel: translate("layout.resizeSidebar"),
    cssVariable: "--sidebar-width",
    defaultWidth: SIDEBAR_DEFAULT_WIDTH,
    getMaxWidth: getResponsiveSidebarMaxWidth,
    growthDirection: "right",
    maxWidth: SIDEBAR_MAX_WIDTH,
    minWidth: SIDEBAR_MIN_WIDTH,
    storageKey: "pi-sidebar-width",
    widthRef: sidebarWidthRef,
  });
  const rightPanelResizer = useResizablePanel({
    ariaLabel: translate("layout.resizeFilePanel"),
    cssVariable: "--right-panel-width",
    defaultWidth: RIGHT_PANEL_FALLBACK_WIDTH,
    getDefaultWidth: getResponsiveRightPanelWidth,
    getMaxWidth: getResponsiveRightPanelMaxWidth,
    growthDirection: "left",
    maxWidth: RIGHT_PANEL_MAX_WIDTH,
    minWidth: RIGHT_PANEL_MIN_WIDTH,
    storageKey: "pi-right-panel-width",
    widthRef: rightPanelWidthRef,
  });
  const [rightPanelExpanded, setRightPanelExpanded] = useState(false);
  const rightPanelFullWidth = rightPanelOpen && rightPanelExpanded && !isMobile;
  useEffect(() => {
    if (rightPanelFullWidth) closeTopPanel();
  }, [rightPanelFullWidth, closeTopPanel]);
  useEffect(() => { if (!rightPanelOpen || isMobile) setRightPanelExpanded(false); }, [rightPanelOpen, isMobile]);
  const reclampSidebarWidth = sidebarResizer.reclampWidth;
  const reclampRightPanelWidth = rightPanelResizer.reclampWidth;
  // On mobile the sidebar is an overlay drawer; hide it by default so the chat
  // is visible on load. Runs once the breakpoint resolves after hydration.
  // Mobile drawer actions must not change the remembered desktop preference.
  useEffect(() => {
    setSidebarOpen(isMobile ? false : desktopSidebarOpenRef.current);
  }, [isMobile]);
  useEffect(() => {
    setMobileSidebarReady(true);
  }, []);

  useEffect(() => {
    if (!rightPanelOpen) return;
    reclampSidebarWidth();
    reclampRightPanelWidth();
  }, [reclampRightPanelWidth, reclampSidebarWidth, rightPanelOpen]);
  const chatInputRef = useRef<ChatInputHandle | null>(null);
  const [systemPromptLoading, setSystemLoading] = useState(false);
  const systemPromptLoaderRef = useRef<(() => Promise<void>) | null>(null);
  const systemPromptLoadIdRef = useRef(0);
  const [systemTools, setSystemTools] = useState<ToolEntry[] | null>(null);
  const [systemToolsLoading, setSystemToolsLoading] = useState(false);
  const toolsLoaderRef = useRef<(() => Promise<ToolEntry[]>) | null>(null);
  const toolsLoadIdRef = useRef(0);

  const activeTopPanelRef = useRef(activeTopPanel);
  activeTopPanelRef.current = activeTopPanel;
  // 面板只在打开时加载一次；打开期间改了补充提示词要重新读取。
  const handleSystemPromptAddonChange = useCallback(() => {
    if (activeTopPanelRef.current !== "system") return;
    void systemPromptLoaderRef.current?.().catch((error: unknown) => {
      console.error("加载系统提示词失败:", error);
    });
  }, []);
  const handleSystemPromptLoaderChange = useCallback((loader: (() => Promise<void>) | null) => {
    systemPromptLoadIdRef.current += 1;
    systemPromptLoaderRef.current = loader;
    setSystemLoading(false);
  }, []);

  const handleToolsLoaderChange = useCallback((loader: (() => Promise<ToolEntry[]>) | null) => {
    toolsLoadIdRef.current += 1;
    toolsLoaderRef.current = loader;
    setSystemToolsLoading(false);
  }, []);

  const handleTopPanelToggle = useCallback((panel: TopPanel) => {
    const openingSystemPrompt = panel === "system" && activeTopPanel !== "system";
    const openingTools = panel === "tools" && activeTopPanel !== "tools";
    toggleTopPanel(panel);
    if (openingSystemPrompt && !systemPromptLoading) {
      const load = systemPromptLoaderRef.current;
      if (load) {
        const loadId = ++systemPromptLoadIdRef.current;
        setSystemLoading(true);
        void load().catch((error: unknown) => {
          console.error("加载系统提示词失败:", error);
        }).finally(() => {
          if (systemPromptLoadIdRef.current === loadId) setSystemLoading(false);
        });
      }
    }
    if (openingTools && !systemToolsLoading) {
      const load = toolsLoaderRef.current;
      if (load) {
        const loadId = ++toolsLoadIdRef.current;
        setSystemToolsLoading(true);
        void load().then((tools) => {
          if (toolsLoadIdRef.current === loadId) setSystemTools(tools);
        }).catch((error: unknown) => {
          console.error("加载工具定义失败:", error);
        }).finally(() => {
          if (toolsLoadIdRef.current === loadId) setSystemToolsLoading(false);
        });
      }
    }
  }, [activeTopPanel, systemPromptLoading, systemToolsLoading, toggleTopPanel]);

  const {
    branchActiveLeafId,
    branchTree,
    contextUsage,
    copiedField: copiedSessionField,
    copySessionField: handleCopySessionField,
    onBranchDataChange: handleBranchDataChange,
    onBranchLeafChange: handleBranchLeafChange,
    onContextUsageChange: handleContextUsageChange,
    onShadowControlChange: handleShadowMindControlChange,
    onStatsChange: handleSessionStatsChange,
    onSystemPromptChange: handleSystemPromptChange,
    reset: resetSessionViews,
    shadowControl: shadowSessionControl,
    stats: sessionStats,
    systemPrompt,
    updateStatsTitle,
  } = useSessionPresentation({ closeTopPanel });
  const refreshSessions = useCallback(() => setRefreshKey((key) => key + 1), []);
  const [autoTopPinSessionIds, setAutoTopPinSessionIds] = useState<string[]>([]);
  const handleAutoTopPinSession = useCallback((sessionId: string) => {
    setAutoTopPinSessionIds((current) => (current.includes(sessionId) ? current : [...current, sessionId]));
  }, []);
  const handleConsumeAutoTopPinSessions = useCallback((sessionIds: readonly string[]) => {
    if (sessionIds.length === 0) return;
    const consumed = new Set(sessionIds);
    setAutoTopPinSessionIds((current) => current.filter((id) => !consumed.has(id)));
  }, []);
  const {
    applyGeneratedTitle,
    beginInitialCwd,
    bumpSessionKey,
    completeInitialRestore,
    consumeCwdSyncSuppression,
    dispatchPending: dispatchPendingNewSession,
    draftTopPinIntent,
    initialSessionRestored,
    markInitialRestorePending,
    isActiveSession,
    isNavigationActive,
    leaveWorkspace,
    markInitialDraftTopPin,
    newSession: startNewSession,
    newSessionCwd,
    notificationSessionLocateRequest,
    pendingNewSessions,
    restoreWorkspaceContext,
    selectSession: handleSelectSession,
    selectedSession,
    sessionCreated: handleSessionCreated,
    sessionCreatedInBackground: handleSessionCreatedInBackground,
    sessionDeleted: handleSessionDeleted,
    sessionForked: handleSessionForked,
    sessionKey,
    syncWorkspaceKey,
    updateDraftCwd,
  } = useSessionNavigation({
    initialSessionId: initialNavigation.sessionId,
    isMobile,
    onMobileSelect: closeMobileSidebar,
    onRefresh: refreshSessions,
    resetSessionViews,
    onAutoTopPinSession: handleAutoTopPinSession,
  });
  // 每份草稿的置顶意图是稳定对象：旧 ChatWindow 的完成回调捕获旧对象，
  // 新开的同目录普通草稿捕获新对象，两边不会互相污染。
  const handleSessionCreatedForNavigation = useCallback(
    (session: SessionInfo, options?: { preserveDraft?: boolean }) => handleSessionCreated(session, options, draftTopPinIntent),
    [draftTopPinIntent, handleSessionCreated],
  );
  const handleSessionCreatedInBackgroundForNavigation = useCallback(
    (session: SessionInfo) => handleSessionCreatedInBackground(session, draftTopPinIntent),
    [draftTopPinIntent, handleSessionCreatedInBackground],
  );
  // 会话记忆只在挂载后读取，避免 SSR 和客户端首帧因 sessionStorage 不同而水合失败。
  useLayoutEffect(() => {
    const next = withTabOpen(initialNavigation, getTabOpen());
    if (next === initialNavigation) return;
    if (next.sessionId) markInitialRestorePending();
    // 先记下置顶草稿的目录，再等 cwd 校验；校验 effect 即使来自首帧旧闭包，
    // 也不会把刚恢复的置顶意图写成普通新建。
    if (next.newSessionTopPin && next.requestedCwd) markInitialDraftTopPin(next.requestedCwd);
    setInitialNavigation(next);
  }, [initialNavigation, markInitialDraftTopPin, markInitialRestorePending]);

  const sessionsWithSelection = useMemo(() => selectedSession
    ? [...sessionCatalog.filter((session) => session.id !== selectedSession.id), selectedSession]
    : sessionCatalog, [selectedSession, sessionCatalog]);
  const activeSessionFamily = useMemo(
    () => getSessionFamily(sessionsWithSelection, selectedSession?.id),
    [selectedSession?.id, sessionsWithSelection],
  );
  const agentStripMembers = getAgentStripMembers(activeSessionFamily, selectedSession?.id, agentStripLocked);
  const handleSelectAgentFromStrip = useCallback((session: SessionInfo) => {
    closeTopPanel();
    handleSelectSession(session);
  }, [closeTopPanel, handleSelectSession]);
  const {
    dismissNotification,
    notificationController,
    notifications: floatingNotifications,
  } = useSessionNotifications(selectedSession?.id ?? null);
  const { notifySession } = notificationController;
  const getNotificationFolderName = useCallback((sessionId: string) => {
    const cwd = sessionsWithSelection.find((session) => session.id === sessionId)?.cwd;
    return cwd ? getFileName(cwd) || undefined : undefined;
  }, [sessionsWithSelection]);
  useGlobalAttentionNotifications({
    notifySession,
    attentionTitle: translate("chat.notificationAttentionTitle"),
    attentionBody: translate("chat.notificationAttentionBody"),
  });
  const handleSidebarSelectSession = useCallback((session: SessionInfo, isRestore = false, entryId?: string, blockIndex?: number) => {
    setSearchTarget(entryId ? { sessionId: session.id, entryId, blockIndex } : null);
    handleSelectSession(session, isRestore);
  }, [handleSelectSession]);
  const handleSearchTargetHandled = useCallback((target: { sessionId: string; entryId: string }) => {
    setSearchTarget((current) => current === target ? null : current);
  }, []);
  const { runningSessionIds, awaitingInputSessionIds, startingSessions, subagentsActiveSessionIds, recentSubagentSessionIds, suppressedCompletionSessionIds, backgroundActivity, sessionListVersion, getCompletionSummary, readAt, getUnreadMarkTime, getServerNow } = useRunningSessions();
  // 历史消息按会话关系识别，新建和刚结束的子代理由运行轮询补齐。侧聊和团队成员沿用各自的通知规则。
  const subagentSessionIds = useMemo(() => {
    const ids = new Set(recentSubagentSessionIds);
    for (const session of sessionCatalog) {
      if (session.relation?.kind === "subagent") ids.add(session.id);
    }
    return ids;
  }, [recentSubagentSessionIds, sessionCatalog]);
  const hudSubagents = useMemo(() => (
    activeSessionFamily?.subagents.map((sub) => ({
      session: sub,
      running: runningSessionIds.has(sub.id),
      isSide: sub.relation?.kind === "side",
    })) ?? []
  ), [activeSessionFamily?.subagents, runningSessionIds]);
  const runningSessionTransitions = useRunningSessionTransitions(runningSessionIds, selectedSession?.id ?? null, subagentsActiveSessionIds);
  // The debug panel's reader of the chat's own state: kept in a ref, so registering renders
  // nothing, and read only by the open panel (DebugPanel), never on AppShell's renders.
  const debugSnapshotReaderRef = useRef<(() => DebugClientSession) | null>(null);
  const handleDebugSnapshotReaderChange = useCallback((reader: (() => DebugClientSession) | null) => {
    debugSnapshotReaderRef.current = reader;
  }, []);
  // 顶栏「刷新」：读取入口登记在 CHAT 子树里，顶栏从这里取——它和回到前台是同一条补读。
  const sessionRefreshRef = useRef<(() => Promise<boolean>) | null>(null);
  const handleSessionRefreshChange = useCallback((refresh: (() => Promise<boolean>) | null) => {
    sessionRefreshRef.current = refresh;
  }, []);
  // 没有已挂载的聊天（例如刚切走）就没有可重读的读取入口：按「没刷新成」回答，
  // 顶栏因此只收转圈、不显示完成对勾。
  const handleSessionRefresh = useCallback(
    () => sessionRefreshRef.current?.() ?? Promise.resolve(false),
    [],
  );
  // The panel reports the page's visibility history from the first mount on, opened or not.
  useEffect(() => {
    startPageVisibilityTracking();
  }, []);
  // Escape inside the debug panel gives focus back to the Debug button once the panel is gone.
  const closeDebugPanel = useCallback((restoreFocus: boolean) => {
    closeDebugPanelState();
    if (restoreFocus) requestAnimationFrame(() => focusIfLost(document, document.querySelector<HTMLElement>("[data-debug-button]")));
  }, [closeDebugPanelState]);
  useBackgroundCompletionNotifications(
    runningSessionTransitions,
    notifySession,
    translate("i18n.sessionComplete"),
    translate("chat.notificationDoneBody"),
    getNotificationFolderName,
    getCompletionSummary,
    translate("i18n.taskFailed"),
    suppressedCompletionSessionIds,
    subagentSessionIds,
  );

  const {
    generate: handleAutoName,
    status: autoNameStatus,
  } = useSessionAutoName({
    applyGeneratedTitle,
    closeTopPanel,
    isActiveSession,
    onRefresh: refreshSessions,
    sessionId: selectedSession?.id ?? null,
    updateStatsTitle,
  });

  const openSessionStatsPanel = useCallback(() => openTopPanel("session"), [openTopPanel]);

  // The composer opens Settings too: a bare /mcp opens Settings › MCP (useAgentSession).
  const openSettingsSection = useCallback((section: SettingsSection) => {
    setSettingsOpenAtHome(false);
    setSettingsSection(section);
  }, []);

  const handleSidebarToggle = useCallback(() => {
    if (isMobile) closeTopPanel();
    setSidebarOpen((open) => {
      const next = !open;
      if (!isMobile) desktopSidebarOpenRef.current = next;
      return next;
    });
  }, [closeTopPanel, isMobile]);

  // 移动端右侧面板与侧栏会盖住聊天区，插入提及后回到输入框才看得到结果；桌面端并排显示，保持原状。
  const revealChatAfterMention = useCallback(() => {
    if (!isMobile) return;
    closeFilePanel();
    closeMobileSidebar();
  }, [closeFilePanel, closeMobileSidebar, isMobile]);

  // Same @mention format as the chat input's @ autocomplete, so the agent's
  // read tool resolves it the same way (it strips the @ prefix).
  const handleAtMention = useCallback((relativePath: string, isDir: boolean) => {
    chatInputRef.current?.insertText(buildAtMentionText(relativePath, isDir));
    revealChatAfterMention();
  }, [revealChatAfterMention]);

  const handleAtMentions = useCallback((entries: Array<{ path: string; isDir: boolean }>) => {
    const mentions = buildAtMentionsText(entries);
    if (!mentions) return;
    chatInputRef.current?.insertText(mentions);
    revealChatAfterMention();
  }, [revealChatAfterMention]);

  const openSessionInPage = useCallback((sessionId: string) => {
    const target = sessionCatalog.find((session) => session.id === sessionId);
    if (!target) return false;
    handleSelectSession(target);
    return true;
  }, [sessionCatalog, handleSelectSession]);

  const handleFileLineMention = useCallback((relativePath: string, startLine: number, endLine: number) => {
    chatInputRef.current?.insertText(buildFileLineMentionText(relativePath, startLine, endLine));
    revealChatAfterMention();
  }, [revealChatAfterMention]);

  const [activeCwd, setActiveCwd] = useState<string | null>(null);
  const activeProjectRootRef = useRef<string | null>(null);

  useEffect(() => {
    const requestedCwd = initialNavigation.requestedCwd;
    if (!requestedCwd) return;

    const controller = new AbortController();
    setInitialCwdStatus("validating");
    setInitialCwdError(null);

    void validateSessionDirectory(requestedCwd, controller.signal)
      .then((validatedCwd) => {
        if (controller.signal.aborted) return;
        // The sidebar will notify us when it adopts this cwd. Avoid remounting
        // the just-created empty chat during that initial synchronization.
        beginInitialCwd(validatedCwd, { topPinOnCreate: initialNavigation.newSessionTopPin === true });
        setInitialCwdStatus("ready");
        if (!new URLSearchParams(window.location.search).get("cwd")) {
          router.replace(`?cwd=${encodeURIComponent(validatedCwd)}`, { scroll: false });
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setInitialCwdError(errorMessage(error));
        setInitialCwdStatus("error");
      });

    return () => controller.abort();
  }, [beginInitialCwd, initialNavigation, router]);
  const worktreeCwd = selectedSession?.cwd ?? newSessionCwd ?? activeCwd;
  const { snapshot: worktreeState, create: createWorktree, removedDirectory } = useWorktreeState(worktreeCwd);
  const [folderRequest, setFolderRequest] = useState<{
    key: number; topPinOnCreate?: boolean; busy?: boolean; error?: string;
  } | null>(null);
  const handleNewSession = useCallback<typeof startNewSession>((id, cwd, options) => {
    // 仅调整新会话的目录，历史会话仍按原 cwd 读取。
    const plan = planNewSessionDirectory(cwd, removedDirectory?.cwd ?? null,
      removedDirectory?.projectRoot ?? selectedSession?.projectRoot ?? null);
    if (plan.needsFolderPicker) {
      setFolderRequest({ key: sessionKey, ...options });
      return;
    }
    startNewSession(id, plan.cwd ?? cwd, options);
  }, [removedDirectory, selectedSession?.projectRoot, sessionKey, startNewSession]);

  const handleCwdChange = useCallback((cwd: string | null, projectRoot?: string | null, projectKey?: string | null) => {
    setActiveCwd(cwd);
    // Skip if cwd is null (initial mount).
    if (!cwd) return;
    // URL 链接的会话已不存在时，这次采用的项目保持空白新会话，不恢复其上次打开的会话（#1168）。
    const skipWorkspaceRestore = skipWorkspaceRestoreRef.current;
    skipWorkspaceRestoreRef.current = false;
    const newProject = projectKey ?? projectRoot ?? cwd;
    syncWorkspaceKey(newProject);
    const currentProject = activeProjectRootRef.current
      ?? (selectedSession ? (selectedSession.projectRoot ?? selectedSession.cwd) : null);
    activeProjectRootRef.current = newProject;

    // Keep the project identity in sync during the initial URL restore without
    // remounting the just-created or restored chat.
    if (consumeCwdSyncSuppression()) return;
    // Selecting an existing session updates the sidebar cwd in a separate
    // effect. That notification can arrive after selectedSession has changed;
    // never interpret the session's own cwd synchronization as a request to
    // close the session and open a blank new-session view.
    if (selectedSession?.cwd === cwd) return;
    // 点击“新增会话”后，侧栏会继续同步目标 cwd；此时必须保留显式创建意图，
    // 不能把该同步误判为普通工作区切换并恢复上次打开的旧会话。
    if (!selectedSession && newSessionCwd === cwd) return;
    // Worktrees of one repo share a project root. Moving the effective cwd
    // within the same project (e.g. switching worktree, or clicking a session
    // that lives in another worktree) must not close the open session.
    if (currentProject === newProject) {
      return;
    }
    // Close any session that belongs to a different project — it no longer
    // matches the selected project directory.
    leaveWorkspace(cwd);
    // 保持项目隔离，但暂存离开项目的文件标签，切回时恢复（d69b33e）。
    // 子代理标签属于旧项目的会话，直接丢弃；终端跨项目保留，激活中的终端继续占用面板。
    const keepPanelForTerminal = activeTerminalTabId !== null && rightPanelOpen;
    const keepPanelForBoard = Boolean(activeOverlayTabId?.startsWith("board:") && rightPanelOpen);
    switchFileWorkspaceTabs(currentProject, newProject);
    setOverlayTabs((prev) => prev.filter((tab) => tab.kind === "board"));
    setActiveOverlayTabId((current) => (current?.startsWith("board:") ? current : null));
    if (keepPanelForTerminal) activatePanelTab(activeTerminalTabId);
    else if (keepPanelForBoard) openFilePanel();
    if (!skipWorkspaceRestore) restoreWorkspaceContext(newProject);
    router.replace(typeof window !== "undefined" ? window.location.pathname : "/", { scroll: false });
  }, [activatePanelTab, activeOverlayTabId, activeTerminalTabId, consumeCwdSyncSuppression, leaveWorkspace, newSessionCwd, openFilePanel, restoreWorkspaceContext, rightPanelOpen, router, selectedSession, switchFileWorkspaceTabs, syncWorkspaceKey]);

  // Global keyboard shortcuts (handles Esc, Ctrl+Alt+N etc.)
  useGlobalKeyboardShortcuts({
    onNewSession: (cwd: string) => handleNewSession(`kb-${Date.now()}`, cwd),
    activeCwd,
  });


  // The badge is for an unseen tab: opening it puts the finished chat on screen (#1484).
  useEffect(() => {
    const clearIfSeen = () => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      setHiddenFinishedSessionIds((prev) => (prev.size === 0 ? prev : new Set()));
    };
    clearIfSeen();
    document.addEventListener("visibilitychange", clearIfSeen);
    window.addEventListener("focus", clearIfSeen);
    return () => {
      document.removeEventListener("visibilitychange", clearIfSeen);
      window.removeEventListener("focus", clearIfSeen);
    };
  }, []);

  const handleAgentEnd = useCallback(() => {
    if (selectedSession && !isHiddenRelation(selectedSession.relation)
      && (document.visibilityState !== "visible" || !document.hasFocus())) {
      const finishedId = selectedSession.id;
      setHiddenFinishedSessionIds((prev) => (prev.has(finishedId) ? prev : new Set(prev).add(finishedId)));
    }
    setExplorerRefreshKey((k) => k + 1);
  }, [selectedSession]);

  const handleSessionListRefresh = useCallback(() => {
    setRefreshKey((k) => k + 1);
  }, []);
  const requestAgentSessionListRefresh = useSessionListRefreshCoordinator(handleSessionListRefresh);


  const handleExplorerRefresh = useCallback(() => {
    setExplorerRefreshKey((k) => k + 1);
  }, []);

  // 运行中写入的文件随时出现在文件树里，而不只在结束时（#1144）：只读工具以外的工具结束后，每秒最多刷新一次。
  const toolEndRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleToolEnd = useCallback((toolName: string) => {
    if (READ_ONLY_TOOL_NAMES.has(toolName) || toolEndRefreshTimerRef.current) return;
    toolEndRefreshTimerRef.current = setTimeout(() => {
      toolEndRefreshTimerRef.current = null;
      setExplorerRefreshKey((k) => k + 1);
    }, TOOL_END_REFRESH_MS);
  }, []);
  useEffect(() => () => {
    if (toolEndRefreshTimerRef.current) clearTimeout(toolEndRefreshTimerRef.current);
  }, []);

  // 侧栏在初始会话不在列表中时调用。只有该 id 来自 URL（而非本标签页的记忆）时才跳过工作区恢复。
  const skipWorkspaceRestoreRef = useRef(false);
  const initialLinkedSessionId = linkedSessionId(initialNavigation);
  const handleInitialRestoreDone = useCallback(() => {
    completeInitialRestore();
    if (initialLinkedSessionId) skipWorkspaceRestoreRef.current = true;
  }, [completeInitialRestore, initialLinkedSessionId]);



  // The explorer moved, renamed or deleted an entry: open tabs of it (or of
  // anything below a folder) follow it or close, parked workspaces included.
  const handleFileEntryMoved = useCallback((from: string, to: string) => {
    retargetFileEntry(from, to);
    setPanelTabOrder((order) => order.map((id) => retargetFileTabId(id, from, to)));
  }, [retargetFileEntry]);

  const handleFileEntryDeleted = useCallback((deleted: string) => {
    dropFileEntry(deleted, terminalTabs.length > 0 || overlayTabs.length > 0);
  }, [dropFileEntry, overlayTabs.length, terminalTabs.length]);

  const handleOpenLinkedFile = useCallback((filePath: string, target?: FileLinkTarget | number) => {
    handleOpenFile(filePath, getFileName(filePath), { sourceSessionId: selectedSession?.id ?? null, target });
  }, [handleOpenFile, selectedSession?.id]);

  const handleOpenTerminal = useCallback((cwd: string) => {
    const existing = terminalTabs.find((tab) => tab.cwd === cwd);
    const tab = existing ?? newTerminalTab(cwd);
    if (!existing) setTerminalTabs((tabs) => [...tabs, tab]);
    setActiveTerminalTabId(tab.id);
    setActiveOverlayTabId(null);
    activatePanelTab(tab.id);
    if (isMobile) setSidebarOpen(false);
  }, [activatePanelTab, terminalTabs, isMobile]);

  const handleNewTerminal = useCallback((cwd: string) => {
    const tab = newTerminalTab(cwd);
    // 按实际提交时的标签列表编号，连续点击也不会重号。
    setTerminalTabs((tabs) => [...tabs, { ...tab, n: nextTerminalNumber(tabs, cwd) }]);
    setActiveTerminalTabId(tab.id);
    setActiveOverlayTabId(null);
    activatePanelTab(tab.id);
  }, [activatePanelTab]);

  // Subagent work opens in a right-panel tab instead of hijacking the main chat.
  const handleOpenSubagentTab = useCallback((sessionId: string, label: string, side?: boolean) => {
    const id = agentOverlayTabId(sessionId);
    setOverlayTabs((prev) => {
      if (prev.some((tab) => tab.id === id)) return prev;
      // Every side chat has the same name, and `/side` can be used again and
      // again: the lowest number no open tab shows tells them apart.
      let numbered = label;
      for (let number = 2; side && prev.some((tab) => tab.label === numbered); number += 1) numbered = `${label} ${number}`;
      return [...prev, { id, kind: "agent" as const, sessionId, label: numbered, ...(side ? { side: true } : {}) }];
    });
    setActiveTerminalTabId(null);
    setActiveOverlayTabId(id);
    openFilePanel();
    if (isMobile) setSidebarOpen(false);
  }, [isMobile, openFilePanel]);

  // A dev server's preview opens beside files and terminals, like a subagent.
  const handleOpenServerPreview = useCallback((serverId: string, label: string) => {
    const id = serverOverlayTabId(serverId);
    setOverlayTabs((prev) => prev.some((tab) => tab.id === id) ? prev : [...prev, { id, kind: "server", serverId, label }]);
    setActiveTerminalTabId(null);
    setActiveOverlayTabId(id);
    openFilePanel();
    if (isMobile) setSidebarOpen(false);
  }, [isMobile, openFilePanel]);

  const handleOpenTeamBoard = useCallback((teamId: string, teamName: string) => {
    const id = boardOverlayTabId(teamId);
    setOverlayTabs((prev) => prev.some((tab) => tab.id === id)
      ? prev.map((tab) => tab.id === id && tab.kind === "board" ? { ...tab, label: teamName } : tab)
      : [...prev, { id, kind: "board", teamId, label: teamName }]);
    setActiveTerminalTabId(null);
    setActiveOverlayTabId(id);
    openFilePanel();
    if (isMobile) setSidebarOpen(false);
  }, [isMobile, openFilePanel]);

  const handleOpenTeamMemberSession = useCallback((sessionId: string) => {
    void fetch(`/api/sessions?id=${encodeURIComponent(sessionId)}`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { sessions?: SessionInfo[] } | null) => {
        const match = data?.sessions?.find((s) => s.id === sessionId);
        if (match) handleSidebarSelectSession(match);
      })
      .catch(() => undefined);
  }, [handleSidebarSelectSession]);

  // The agent switcher's side-panel button: opens a subagent's tab, or closes
  // it when the open panel already has it (the panel closes with its last tab).
  // The switcher stays open beside the panel, except on phones, where the
  // panel covers the chat.
  const openSubagentTabIds = useMemo(
    () => new Set(rightPanelOpen ? overlayTabs.flatMap((tab) => tab.kind === "agent" ? [tab.sessionId] : []) : []),
    [overlayTabs, rightPanelOpen],
  );
  const handleToggleSubagentTab = (sessionId: string, label: string) => {
    if (openSubagentTabIds.has(sessionId)) {
      handleClosePanelTab(agentOverlayTabId(sessionId));
      return;
    }
    if (isMobile) closeTopPanel();
    handleOpenSubagentTab(sessionId, label);
  };

  // A side chat's tab belongs to its parent's panel: opened here while the main
  // chat shows that family, else saved with the parent, where the restore effect
  // above finds it as the parent arrives. False when it waits there.
  const openSideChatTab = useCallback((session: SessionInfo, label: string) => {
    const parentId = session.relation?.kind === "side" ? session.relation.parentSessionId : null;
    if (!parentId || parentId === sideTabOwnerRef.current) {
      handleOpenSubagentTab(session.id, label, true);
      return true;
    }
    try {
      const key = sideTabsKey(parentId);
      window.sessionStorage.setItem(key, appendSideTab(window.sessionStorage.getItem(key), session.id, label));
    } catch { /* storage is optional */ }
    return false;
  }, [handleOpenSubagentTab]);

  // A search hit in a side chat never picks it as the main chat (ADR 0007): its
  // parent opens with the side chat's tab, as the Agents switcher's tab button
  // shows it.
  const handleSelectSideChat = useCallback((session: SessionInfo, entryId?: string, blockIndex?: number) => {
    const target = sideChatHit(session, sessionCatalog, translate("agentSwitcher.sideChat"));
    const parent = target ? sessionCatalog.find((item) => item.id === target.parentSessionId) : undefined;
    // The search can read a list newer than this page's, which the running poll
    // brings up to date: until then a parent it lacks cannot be opened.
    if (!target || !parent) return;
    setSearchTarget(entryId ? { sessionId: session.id, entryId, blockIndex } : null);
    // The side chat is listed at once: a tab restore keeps only listed sessions.
    setSessionCatalog((prev) => (prev.some((item) => item.id === session.id) ? prev : [session, ...prev]));
    if (!openSideChatTab(session, target.label)) handleSelectSession(parent);
  }, [handleSelectSession, openSideChatTab, sessionCatalog, translate]);

  // `/side` landed (hooks/useAgentSession): open the forked chat's tab, seed
  // its composer when the command carried a prompt, and refresh the list so
  // the family's badge folds the new member in. A fork that landed after the
  // main chat moved on leaves its tab with its own session.
  const handleSideSession = useCallback((session: SessionInfo, prompt: string | null) => {
    if (prompt) setSideChatPrompts((prev) => ({ ...prev, [session.id]: prompt }));
    setSessionCatalog((prev) => [session, ...prev.filter((item) => item.id !== session.id)]);
    openSideChatTab(session, translate("agentSwitcher.sideChat"));
    setRefreshKey((key) => key + 1);
  }, [openSideChatTab, translate]);

  // The switcher's New side chat, on the main agent's row, whichever family member the main chat shows.
  const handleNewSideChat = useCallback(async (rootSessionId: string, prompt: string | null = null, name?: string) => {
    const result = await createSideChat(rootSessionId, translate, name);
    if ("error" in result) return result.error;
    if (isMobile) closeTopPanel();
    handleSideSession(result.session, prompt);
    return null;
  }, [closeTopPanel, handleSideSession, isMobile, translate]);

  // 文件可能来自其他会话。引用和侧聊始终发往当前聊天。
  const quoteSourceSessionId = isHiddenRelation(selectedSession?.relation) ? undefined : selectedSession?.id;
  const fileQuoteActions = useMemo(() => quoteSelectionEnabled ? {
    chatInputRef,
    revealComposer: () => {
      // 插入会聚焦输入框，先收起覆盖它的面板。
      flushSync(() => {
        setRightPanelExpanded(false);
        if (isMobile) {
          closeFilePanel();
          closeMobileSidebar();
        }
      });
    },
    startSideChat: quoteSourceSessionId
      ? (prompt: string, quote: string) => handleNewSideChat(quoteSourceSessionId, prompt, quote)
      : undefined,
  } : undefined, [closeFilePanel, closeMobileSidebar, handleNewSideChat, isMobile, quoteSelectionEnabled, quoteSourceSessionId]);

  // A side chat's first prompt names it: read the name when a run in an open tab starts or ends.
  const runningSideTabs = overlayTabs.flatMap((tab) => tab.kind === "agent" && tab.side && runningSessionIds.has(tab.sessionId) ? [tab.sessionId] : []).join();
  useEffect(() => {
    if (runningSideTabs) setRefreshKey((key) => key + 1);
  }, [runningSideTabs]);

  const handleTerminalClosed = (tab: TerminalTab) => {
    const replacement = tab.closing === "restart" ? newTerminalTab(tab.cwd, tab.n) : null;
    const remaining = terminalTabs.filter((item) => item.id !== tab.id);
    setTerminalTabs((tabs) => tabs.flatMap((item) => item.id !== tab.id ? [item] : replacement ? [replacement] : []));
    if (activeTerminalTabId === tab.id) {
      const nextTerminalId = replacement?.id ?? remaining.at(-1)?.id ?? null;
      setActiveTerminalTabId(nextTerminalId);
      if (nextTerminalId) activatePanelTab(nextTerminalId);
      else if (overlayTabs.length > 0) setActiveOverlayTabId(overlayTabs.at(-1)!.id);
      else if (fileTabs.length === 0) closeFilePanel();
    }
  };

  // 归档可能在打开新标签、切换项目或另一条归档之后才返回。只移除目标，不写回旧标签数组。
  const closeOverlayTab = useCallback((tabId: string) => {
    setOverlayTabs((tabs) => tabs.some((tab) => tab.id === tabId) ? tabs.filter((tab) => tab.id !== tabId) : tabs);
  }, []);

  // 一批关闭合并提交后才决定焦点。用户已选中其他标签时不动它，也不重新打开已收起的面板。
  useLayoutEffect(() => {
    if (!activeOverlayTabId || overlayTabs.some((tab) => tab.id === activeOverlayTabId)) return;
    const nextOverlayId = overlayTabs.at(-1)?.id ?? null;
    setActiveOverlayTabId(nextOverlayId);
    if (nextOverlayId || activeTerminalTabId) return;
    const nextTerminalId = terminalTabs.at(-1)?.id;
    if (nextTerminalId) {
      setActiveTerminalTabId(nextTerminalId);
      if (rightPanelOpen) activatePanelTab(nextTerminalId);
    } else if (fileTabs.length === 0) {
      closeFilePanel();
    }
  }, [activeOverlayTabId, overlayTabs, activeTerminalTabId, terminalTabs, fileTabs.length, rightPanelOpen, activatePanelTab, closeFilePanel]);

  const confirmCloseFileDrafts = useCallback((tabs: typeof fileTabs) => {
    // 全部确认后再丢弃草稿，避免取消最后一项时丢掉前面的修改。
    for (const tab of tabs) {
      if (hasUnsavedFileDraft(tab.filePath) && !window.confirm(translate("files.discardEdit", { file: tab.label }))) return false;
    }
    for (const tab of tabs) endFileDraft(tab.filePath);
    return true;
  }, [translate]);
  const handleClosePanelTab = useCallback((tabId: string) => {
    if (terminalTabs.some((tab) => tab.id === tabId)) {
      setTerminalTabs((tabs) => tabs.map((tab) => tab.id === tabId && !tab.closing ? { ...tab, closing: "close" } : tab));
      return;
    }
    if (overlayTabs.some((tab) => tab.id === tabId)) {
      closeOverlayTab(tabId);
      return;
    }
    if (!confirmCloseFileDrafts(fileTabs.filter((tab) => tab.id === tabId))) return;
    const closingActiveFile = activeTerminalTabId === null && activeOverlayTabId === null && activeFileTabId === tabId;
    const remainingFiles = fileTabs.filter((tab) => tab.id !== tabId);
    closeFileTab(tabId);
    if (closingActiveFile && remainingFiles.length === 0) {
      const nextTerminalId = terminalTabs.at(-1)?.id ?? null;
      const nextOverlay = overlayTabs.at(-1);
      if (nextTerminalId) {
        setActiveTerminalTabId(nextTerminalId);
        activatePanelTab(nextTerminalId);
      } else if (nextOverlay) {
        setActiveOverlayTabId(nextOverlay.id);
        openFilePanel();
      }
    }
  }, [activatePanelTab, activeOverlayTabId, activeFileTabId, activeTerminalTabId, overlayTabs, closeFileTab, confirmCloseFileDrafts, closeOverlayTab, fileTabs, openFilePanel, terminalTabs]);

  const handleCloseAllFileTabs = useCallback(() => {
    if (!confirmCloseFileDrafts(fileTabs)) return;
    const nextTerminalId = activeTerminalTabId ?? (activeOverlayTabId ? null : terminalTabs.at(-1)?.id ?? null);
    const nextAgentId = nextTerminalId ? null : activeOverlayTabId ?? overlayTabs.at(-1)?.id ?? null;
    clearFileTabs();
    setActiveTerminalTabId(nextTerminalId);
    setActiveOverlayTabId(nextAgentId);
    if (nextTerminalId) activatePanelTab(nextTerminalId);
    else if (nextAgentId) openFilePanel();
  }, [activatePanelTab, activeOverlayTabId, activeTerminalTabId, overlayTabs, clearFileTabs, confirmCloseFileDrafts, fileTabs, openFilePanel, terminalTabs]);

  // An extension's ctx.shutdown() ended the session's runtime, as pi quits: leave it the
  // way a deleted session is left (the refreshed list shows whether its file remains).
  const handleSessionEnded = useCallback((sessionId: string) => {
    handleSessionDeleted(sessionId);
    closeOverlayTab(agentOverlayTabId(sessionId));
  }, [handleSessionDeleted, closeOverlayTab]);

  // 从智能体面板归档时，正在查看的会话回到主会话，其他会话只关对应标签。
  const handleDeleteSideChat = useCallback(async (sessionId: string, root: SessionInfo): Promise<string | null> => {
    const result = await deleteSideChat(sessionId);
    if (result) return result.error;
    clearDraft(sessionId);
    closeOverlayTab(agentOverlayTabId(sessionId));
    // 请求可能等到用户切走后才返回，只在此刻仍选中这个会话时回到主会话。
    if (isActiveSession(sessionId)) {
      handleSelectSession(root);
      setRefreshKey((key) => key + 1);
    } else {
      handleSessionDeleted(sessionId);
    }
    return null;
  }, [closeOverlayTab, handleSelectSession, handleSessionDeleted, isActiveSession]);

  // Side tabs follow their main session (saved in this browser tab, restored on return or reload);
  // subagent tabs stay open within a project.
  const sideTabOwner = activeSessionFamily?.root.id ?? null;
  const sideTabOwnerRef = useRef<string | null>(null);
  const sideTabsRestoredRef = useRef(false);
  useEffect(() => {
    if (sessionCatalog.length === 0) return;
    if (sideTabsRestoredRef.current && sideTabOwnerRef.current === sideTabOwner) {
      if (!sideTabOwner) return;
      try {
        const tabs = overlayTabs.flatMap((tab) => tab.kind === "agent" && tab.side ? [{ sessionId: tab.sessionId, label: tab.label, side: true as const }] : []);
        if (tabs.length === 0) window.sessionStorage.removeItem(sideTabsKey(sideTabOwner));
        else window.sessionStorage.setItem(sideTabsKey(sideTabOwner), JSON.stringify({ tabs, activeId: activeOverlayTabId, open: rightPanelOpen }));
      } catch { /* storage is optional */ }
      return;
    }
    sideTabsRestoredRef.current = true;
    sideTabOwnerRef.current = sideTabOwner;
    let restored: ReturnType<typeof restoreSideTabs> = { tabs: [], activeId: null, open: false };
    if (sideTabOwner) {
      try {
        restored = restoreSideTabs(window.sessionStorage.getItem(sideTabsKey(sideTabOwner)), sideTabOwner, sessionCatalog);
      } catch { /* storage is optional */ }
    }
    const activeNonSideOverlay = activeOverlayTabId
      ? overlayTabs.some((tab) => tab.id === activeOverlayTabId && !(tab.kind === "agent" && tab.side))
      : false;
    setOverlayTabs((tabs) => [
      ...tabs.filter((tab) => !(tab.kind === "agent" && tab.side)),
      ...restored.tabs.map((tab) => ({ id: agentOverlayTabId(tab.sessionId), kind: "agent" as const, sessionId: tab.sessionId, label: tab.label, side: true })),
    ]);
    if (activeNonSideOverlay) {
      // 团队看板、开发服务器、子代理等非侧聊标签在切换会话时保持激活，不被新会话的侧聊状态覆盖。
      return;
    }
    const restoredActive = restored.activeId === agentOverlayTabId(selectedSession?.id ?? "") ? null : restored.activeId;
    setActiveOverlayTabId(restoredActive);
    if (restoredActive) {
      setActiveTerminalTabId(null);
      if (restored.open) openFilePanel();
    } else if (fileTabs.length === 0 && terminalTabs.length === 0 && !overlayTabs.some((tab) => !(tab.kind === "agent" && tab.side))) {
      // The panel held only the previous session's side tabs: nothing is left to show.
      closeFilePanel();
    }
  }, [activeOverlayTabId, closeFilePanel, fileTabs.length, terminalTabs.length, openFilePanel, overlayTabs, rightPanelOpen, selectedSession?.id, sessionCatalog, sideTabOwner]);

  // One session, one chat: opening a subagent or side chat in the main chat closes its tab.
  const selectedSessionId = selectedSession?.id;
  useEffect(() => {
    if (selectedSessionId && overlayTabs.some((tab) => tab.kind === "agent" && tab.sessionId === selectedSessionId)) {
      handleClosePanelTab(agentOverlayTabId(selectedSessionId));
    }
  }, [overlayTabs, handleClosePanelTab, selectedSessionId]);

  const handleViewFullHistory = useCallback(() => {
    if (!selectedSession) return;
    window.open(
      `/api/sessions/${encodeURIComponent(selectedSession.id)}/export?inline=1`,
      "_blank",
      "noopener,noreferrer",
    );
  }, [selectedSession]);

  // Show chat area if a session is selected, or if we have a cwd to start a new session in
  const effectiveNewSessionCwd = newSessionCwd ?? (selectedSession === null && activeCwd ? activeCwd : null);
  const activeShadowScopeKey = selectedSession?.id ?? (effectiveNewSessionCwd ? `new:${effectiveNewSessionCwd}` : null);
  const activeShadowSessionControl = shadowSessionControl?.scopeKey === activeShadowScopeKey
    ? shadowSessionControl
    : null;
  const pendingNewSessionControl: PendingNewSessionControl = effectiveNewSessionCwd
    ? (pendingNewSessions.get(effectiveNewSessionCwd) ?? DEFAULT_PENDING_NEW_SESSION_CONTROL)
    : DEFAULT_PENDING_NEW_SESSION_CONTROL;
  const showChat = selectedSession !== null || effectiveNewSessionCwd !== null;
  const mobileOutlineOpen = Boolean(selectedSession && mobileOutlineSessionId === selectedSession.id);
  const closeMobileOutline = useCallback(() => setMobileOutlineSessionId(null), []);
  const mobileOutlineProp = useMemo(
    () => ({ open: mobileOutlineOpen, onClose: closeMobileOutline }),
    [closeMobileOutline, mobileOutlineOpen],
  );
  const chatNewSessionWorktrees = useMemo(() => (
    effectiveNewSessionCwd && worktreeState?.worktrees.some((worktree) => worktree.path === effectiveNewSessionCwd)
      ? worktreeState.worktrees
      : EMPTY_WORKTREES
  ), [effectiveNewSessionCwd, worktreeState]);
  const handleOpenNewSessionInWorktree = useCallback(
    (targetCwd: string) => handleNewSession(`wt-${Date.now()}`, targetCwd),
    [handleNewSession],
  );
  const selectedSessionIdForDiff = selectedSession?.id ?? null;
  const handleOpenFileDiff = useCallback(
    (filePath: string, fileName: string) => handleOpenFile(filePath, fileName, { sourceSessionId: selectedSessionIdForDiff, modeHint: "diff" }),
    [handleOpenFile, selectedSessionIdForDiff],
  );
  const handleGitBranchChanged = useCallback(() => {
    handleExplorerRefresh();
    setRefreshKey((k) => k + 1);
  }, [handleExplorerRefresh]);
  const projectTrustCwd = selectedSession?.cwd ?? effectiveNewSessionCwd;
  // While restoring initial session from URL, don't show the placeholder
  const showPlaceholder = initialSessionRestored && !showChat;
  const handleProjectTrusted = useCallback(() => {
    setModelsRefreshKey((key) => key + 1);
    bumpSessionKey();
  }, [bumpSessionKey]);
  const {
    busy: projectTrustBusy,
    closeDialog: closeProjectTrustDialog,
    dialogOpen: projectTrustDialogOpen,
    error: projectTrustError,
    openDialog: openProjectTrustDialog,
    status: projectTrust,
    trust: handleTrustProject,
    updateStatus: handleProjectTrustChanged,
  } = useProjectTrust({ cwd: projectTrustCwd, onTrusted: handleProjectTrusted });

  const activeFileTab = fileTabs.find((t) => t.id === activeFileTabId) ?? null;
  const activeCwdName = activeCwd ? getFileName(activeCwd) || activeCwd : null;
  const windowTitle = activeCwdName ? `${activeCwdName} - Pi Web` : "Pi Web";

  useEffect(() => {
    const syncWindowTitle = () => {
      if (document.title !== windowTitle) document.title = windowTitle;
    };

    syncWindowTitle();
    const observer = new MutationObserver(syncWindowTitle);
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [windowTitle]);

  const sidebarContent = (
    <>
      <SessionSidebar
        selectedSessionId={selectedSession?.id ?? null}
        selectedSession={selectedSession}
        onSelectSession={handleSidebarSelectSession}
        onSelectSideChat={handleSelectSideChat}
        onNewSession={handleNewSession}
        autoTopPinSessionIds={autoTopPinSessionIds}
        onConsumeAutoTopPinSessions={handleConsumeAutoTopPinSessions}
        initialSessionId={initialNavigation.sessionId}
        skipInitialProjectSelection={initialNavigation.requestedCwd !== null}
        onInitialRestoreDone={handleInitialRestoreDone}
        refreshKey={refreshKey + (sessionListVersion ?? 0)}
        onSessionDeleted={handleSessionDeleted}
        runningSessionIds={runningSessionIds}
        awaitingInputSessionIds={awaitingInputSessionIds}
        subagentSessionIds={subagentSessionIds}
        backgroundActivity={backgroundActivity}
        startingSessions={startingSessions}
        runningSessionTransitions={runningSessionTransitions}
        locateSessionRequest={notificationSessionLocateRequest && activeSessionFamily && selectedSession?.relation?.kind === "side"
          ? { ...notificationSessionLocateRequest, sessionId: activeSessionFamily.root.id }
          : notificationSessionLocateRequest}
        readAt={readAt}
        getUnreadMarkTime={getUnreadMarkTime}
        getServerNow={getServerNow}
        selectedCwd={selectedSession?.cwd ?? newSessionCwd ?? null}
        onCwdChange={handleCwdChange}
        worktreeState={worktreeState}
        onOpenFile={handleOpenFile}
        onFileEntryMoved={handleFileEntryMoved}
        onFileEntryDeleted={handleFileEntryDeleted}
        onOpenTerminal={handleOpenTerminal}
        onOpenTeamBoard={handleOpenTeamBoard}
        explorerRefreshKey={explorerRefreshKey}
        onExplorerRefresh={handleExplorerRefresh}
        onAtMention={handleAtMention}
        onAtMentions={handleAtMentions}
        hiddenFinishedSessionIds={hiddenFinishedSessionIds}
        onSessionsChange={setSessionCatalog}
        onOpenSettings={() => {
          setSettingsOpenAtHome(true);
          setSettingsSection(getLastSettingsSection(projectTrustCwd));
        }}
      />
    </>
  );

  const filePanelToggle = (
    <button
      type="button"
      onClick={toggleFilePanel}
      aria-controls="file-panel"
      aria-expanded={rightPanelOpen}
      title={rightPanelOpen ? translate("files.hidePanel") : translate("files.showPanel")}
      aria-label={rightPanelOpen ? translate("files.hidePanel") : translate("files.showPanel")}
      className={`top-bar-btn top-bar-icon-btn top-bar-end-btn${rightPanelOpen ? " is-active" : ""}`}
    >
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="15" y1="3" x2="15" y2="21" />
      </svg>
    </button>
  );

  return (
    <OpenSessionContext.Provider value={openSessionInPage}>
    <style>{`
      @keyframes session-info-pop {
        0% {
          opacity: 0;
          transform: translateY(-24px);
          filter: blur(6px);
          box-shadow: 0 2px 8px rgba(0,0,0,0);
        }
        55% {
          opacity: 1;
          transform: translateY(0);
          filter: blur(0);
          background: color-mix(in srgb, var(--accent) 8%, var(--bg-panel));
          box-shadow: 0 18px 44px rgba(37,99,235,0.16);
        }
        100% {
          opacity: 1;
          transform: translateY(0);
          filter: blur(0);
          background: var(--bg-panel);
          box-shadow: 0 10px 28px rgba(0,0,0,0.10);
        }
      }
      @keyframes session-info-light-wash {
        0% {
          opacity: 0;
          transform: translateX(-110%) skewX(-16deg);
        }
        24% {
          opacity: 0.42;
        }
        100% {
          opacity: 0;
          transform: translateX(115%) skewX(-16deg);
        }
      }
      .session-info-popover {
        position: relative;
        overflow: hidden;
        transform-origin: top right;
        animation: session-info-pop 360ms ease-out both;
        will-change: transform, opacity, filter, background, box-shadow;
      }
      .session-info-popover::after {
        content: "";
        position: absolute;
        top: 0;
        bottom: 0;
        left: 0;
        width: 44%;
        pointer-events: none;
        background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--accent) 24%, transparent), transparent);
        animation: session-info-light-wash 620ms ease-out both;
      }
      @media (prefers-reduced-motion: reduce) {
        .session-info-popover,
        .session-info-popover::after {
          animation: none;
        }
      }
      @media (max-width: 640px) {
        .sidebar-overlay-backdrop.sidebar-mobile-pending {
          opacity: 0 !important;
          pointer-events: none !important;
        }
        .sidebar-container.sidebar-mobile-pending.sidebar-open {
          transform: translateX(-100%);
          box-shadow: none;
        }
      }
    `}</style>
    <div
      className="app-shell-root"
      style={{
        display: "flex",
        overflow: "hidden",
        paddingTop: "env(safe-area-inset-top)",
        paddingBottom: "env(safe-area-inset-bottom)",
        paddingLeft: "env(safe-area-inset-left)",
        paddingRight: "env(safe-area-inset-right)",
        background: "var(--bg)",
      }}
    >
      {/* Mobile overlay backdrop */}
      <div
        className={`sidebar-overlay-backdrop${mobileSidebarReady ? "" : " sidebar-mobile-pending"}`}
        onClick={() => setSidebarOpen(false)}
        style={{
          position: "fixed",
          inset: 0,
          zIndex: 199,
          background: "rgba(0,0,0,0.4)",
          opacity: sidebarOpen ? 1 : 0,
          pointerEvents: sidebarOpen ? "auto" : "none",
          transition: "opacity 0.25s ease",
        }}
      />

      {/* Left sidebar */}
      <div
        ref={sidebarResizer.panelRef}
        id="session-sidebar"
        inert={rightPanelFullWidth}
        className={`sidebar-container${sidebarOpen ? " sidebar-open" : " sidebar-closed"}${mobileSidebarReady ? "" : " sidebar-mobile-pending"}${sidebarResizer.isResizing ? " sidebar-resizing" : ""}`}
        style={{
          "--sidebar-width": `${sidebarResizer.width}px`,
          background: "var(--bg-panel)",
          borderRight: "1px solid var(--border)",
          display: "flex",
          flexDirection: "column",
          flexShrink: 0,
          zIndex: 200,
        } as React.CSSProperties}
      >
        {sidebarContent}
      </div>
      {sidebarOpen && (
        <div
          {...sidebarResizer.separatorProps}
          inert={rightPanelFullWidth}
          aria-controls="session-sidebar"
          className={`panel-resize-handle sidebar-resize-handle${sidebarResizer.isResizing ? " is-resizing" : ""}`}
          data-resize-handle="sidebar"
          title={`${translate("layout.resizeSidebar")}: ${translate("layout.resizeHint")}`}
        />
      )}

      {/* Center: chat */}
      <div style={{ flex: 1, display: "flex", flexDirection: "column", overflow: "hidden", minWidth: 0 }}>
        <AppTopBar
          activePanel={activeTopPanel}
          endAction={filePanelToggle}
          workspaceToolbarRef={setMobileWorkspaceTarget}
          outline={{
            available: Boolean(selectedSession),
            open: mobileOutlineOpen,
            onToggle: () => setMobileOutlineSessionId(mobileOutlineOpen ? null : selectedSession?.id ?? null),
          }}
          locale={locale}
          navigation={{
            activeLeafId: branchActiveLeafId,
            branchTree,
            isMobile,
            onLeafChange: handleBranchLeafChange,
            onSidebarToggle: handleSidebarToggle,
            sidebarOpen,
            topBarRef,
          }}
          onTogglePanel={handleTopPanelToggle}
          onOpenToolSettings={() => setToolSettingsOpen(true)}
          session={{
            // The Agents panel also starts side chats, so it is there for any saved session.
            agentsBadge: activeSessionFamily ? getAgentsBadge(activeSessionFamily.subagents, runningSessionIds) : null,
            autoNameStatus,
            contextUsage,
            hasPersistedSession: Boolean(selectedSession),
            identityKey: selectedSession?.id ?? effectiveNewSessionCwd ?? "none",
            messageCount: selectedSession?.messageCount ?? 0,
            onAutoName: () => void handleAutoName(),
            onHistory: handleViewFullHistory,
            onRefresh: handleSessionRefresh,
            onSystemPromptAddonChange: handleSystemPromptAddonChange,
            shadowControl: activeShadowSessionControl,
            show: showChat,
            stats: sessionStats,
            systemPrompt,
          }}
          translate={translate}
          trust={{
            needsTrust: Boolean(projectTrust?.requiresTrust && !projectTrust.trusted),
            onOpen: openProjectTrustDialog,
          }}
        />
        {showChat && agentStripMembers && activeSessionFamily && selectedSession && activeTopPanel !== "agents" && (
          <AgentMiniStrip
            rootSession={activeSessionFamily.root}
            members={agentStripMembers}
            selectedSessionId={selectedSession.id}
            runningSessionIds={runningSessionIds}
            onSelectSession={handleSelectAgentFromStrip}
            locked={agentStripLocked}
            onToggleLock={toggleAgentStripLock}
          />
        )}
          {activeTopPanel && activeTopPanel !== "debug" && topPanelPos && <AppTopPanels
            activePanel={activeTopPanel}
            agentFamily={activeSessionFamily}
            locale={locale}
            onCopySessionField={handleCopySessionField}
            onSelectSession={handleSelectAgentFromStrip}
            onToggleSubagentTab={handleToggleSubagentTab}
            openSubagentTabIds={openSubagentTabIds}
            onNewSideChat={() => activeSessionFamily ? handleNewSideChat(activeSessionFamily.root.id) : Promise.resolve(null)}
            onDeleteSideChat={(sessionId) => activeSessionFamily ? handleDeleteSideChat(sessionId, activeSessionFamily.root) : Promise.resolve(null)}
            position={topPanelPos}
            runningSessionIds={runningSessionIds}
            selectedSessionId={selectedSession?.id ?? null}
            session={{
              contextUsage,
              copiedField: copiedSessionField,
              isMobile,
              selectedSession,
              forkOrigin: activeTopPanel === "session" ? getForkOrigin(selectedSession, sessionCatalog) : undefined,
              stats: sessionStats,
            }}
            systemPrompt={systemPrompt}
            systemPromptLoading={systemPromptLoading}
            tools={systemTools}
            toolsLoading={systemToolsLoading}
            translate={translate}
          />}

          {activeTopPanel === "debug" && showChat && (
              <DebugPanel
                readerRef={debugSnapshotReaderRef}
                selectedSessionId={selectedSession?.id ?? null}
                sessions={sessionsWithSelection}
                onClose={closeDebugPanel}
              />
          )}

        {/* Chat content */}
        <div style={{ flex: 1, overflow: "hidden", position: "relative" }}>
          {showChat ? (
                <ChatWindow
                  key={sessionKey}
                  navigationKey={sessionKey}
                  isNavigationActive={isNavigationActive}
                  session={selectedSession}
                  mobileWorkspaceTarget={mobileWorkspaceTarget}
                  mobileOutline={mobileOutlineProp}
                  searchTarget={searchTarget?.sessionId === selectedSession?.id ? searchTarget : null}
                  onSearchTargetHandled={handleSearchTargetHandled}
                  initialScrollPosition={selectedSession ? sessionScrollPositionsRef.current.get(selectedSession.id) ?? null : null}
                  onScrollPositionChange={handleSessionScrollPositionChange}
                  newSessionCwd={effectiveNewSessionCwd}
                  newSessionWorktrees={chatNewSessionWorktrees}
                  pendingNewSessionControl={pendingNewSessionControl}
                  onPendingNewSessionEvent={dispatchPendingNewSession}
                  notificationController={notificationController}
                  suppressCompletionNotifications={Boolean(selectedSession && suppressedCompletionSessionIds.has(selectedSession.id))}
                  onNewSessionCwdChange={updateDraftCwd}
                  onAgentEnd={handleAgentEnd}
                  onSessionEnded={handleSessionEnded}
                  onSessionCreated={handleSessionCreatedForNavigation}
                  onSessionCreatedInBackground={handleSessionCreatedInBackgroundForNavigation}
                  onSessionListRefresh={requestAgentSessionListRefresh}
                  onSessionForked={handleSessionForked}
                  onSideSession={handleSideSession}
                  modelsRefreshKey={modelsRefreshKey}
                  chatInputRef={chatInputRef}
                  onBranchDataChange={handleBranchDataChange}
                  onSystemPromptChange={handleSystemPromptChange}
                  onDebugSnapshotReaderChange={handleDebugSnapshotReaderChange}
                  onSystemPromptLoaderChange={handleSystemPromptLoaderChange}
                  onToolsLoaderChange={handleToolsLoaderChange}
                  onSessionRefreshChange={handleSessionRefreshChange}
                  onShadowMindControlChange={handleShadowMindControlChange}
                  onSessionStatsChange={handleSessionStatsChange}
                  onSessionStatsPanelOpen={openSessionStatsPanel}
                  onOpenSettings={openSettingsSection}
                  onContextUsageChange={handleContextUsageChange}
                  onOpenFile={handleOpenLinkedFile}
                  onFilesUploaded={handleExplorerRefresh}
                  onOpenSubagent={handleOpenSubagentTab}
                  onOpenServerPreview={handleOpenServerPreview}
                  onToolEnd={handleToolEnd}
                  quoteSelectionEnabled={quoteSelectionEnabled}
                  initialPrompt={pendingQuotePrompt && pendingQuotePrompt.sessionId === selectedSession?.id ? pendingQuotePrompt.text : undefined}
                  onInitialPromptConsumed={handleInitialQuotePromptConsumed}
                  worktreeState={worktreeState && worktreeCwd && worktreeState.forCwd === worktreeCwd ? worktreeState : null}
                  onCreateWorktree={worktreeState && worktreeCwd && worktreeState.forCwd === worktreeCwd ? createWorktree : undefined}
                  onOpenNewSessionInWorktree={handleOpenNewSessionInWorktree}
                  onOpenFileDiff={handleOpenFileDiff}
                  hudSubagents={hudSubagents}
                  onGitBranchChanged={handleGitBranchChanged}
                />
          ) : initialCwdStatus === "validating" ? (
            <div
              role="status"
              style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, padding: 24, color: "var(--text-muted)", textAlign: "center" }}
            >
               <div style={{ fontSize: 14, color: "var(--text)" }}>{translate("workspace.opening")}</div>
              <div style={{ maxWidth: "min(720px, 100%)", overflowWrap: "anywhere", fontFamily: "var(--font-mono)", fontSize: 12 }}>
                {initialNavigation.requestedCwd}
              </div>
            </div>
          ) : initialCwdStatus === "error" ? (
            <div
              role="alert"
              style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, padding: 24, color: "var(--text-muted)", textAlign: "center" }}
            >
               <div style={{ fontSize: 14, color: "#dc2626" }}>{translate("workspace.unable")}</div>
              <div style={{ maxWidth: "min(720px, 100%)", overflowWrap: "anywhere", fontFamily: "var(--font-mono)", fontSize: 12 }}>
                {initialNavigation.requestedCwd}
              </div>
              <div style={{ maxWidth: 720, fontSize: 12 }}>{initialCwdError}</div>
            </div>
          ) : showPlaceholder ? (
            activeCwd ? (
              <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-muted)", fontSize: 15 }}>
                 {translate("workspace.selectSession")}
              </div>
            ) : (
              <div style={{ position: "absolute", top: 12, left: 12, display: "flex", alignItems: "flex-start", gap: 8, userSelect: "none", pointerEvents: "none" }}>
                <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.7, flexShrink: 0 }}>
                  <line x1="20" y1="12" x2="4" y2="12" /><polyline points="10 6 4 12 10 18" />
                </svg>
                <div>
                   <div style={{ fontSize: 18, fontWeight: 600, color: "var(--text)", marginBottom: 8 }}>{translate("workspace.getStarted")}</div>
                  <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.8 }}>
                     <span style={{ color: "var(--text-dim)", marginRight: 6 }}>1.</span>{translate("workspace.selectProject")}<br />
                     <span style={{ color: "var(--text-dim)", marginRight: 6 }}>2.</span>{translate("workspace.addModels")}
                  </div>
                </div>
              </div>
            )
          ) : null}
        </div>
      </div>

      <div
        aria-hidden="true"
        className={`right-panel-overlay-backdrop${rightPanelOpen ? " is-open" : ""}`}
        onClick={closeFilePanel}
      />
      {rightPanelOpen && (
        <div
          {...rightPanelResizer.separatorProps}
          inert={rightPanelFullWidth}
          aria-controls="file-panel"
          className={`panel-resize-handle right-panel-resize-handle${rightPanelResizer.isResizing ? " is-resizing" : ""}`}
          data-resize-handle="right-panel"
          title={`${translate("layout.resizeFilePanel")}: ${translate("layout.resizeHint")}`}
        />
      )}

      {/* Right panel: file viewer — always mounted, width animated via CSS */}
      <div
        ref={rightPanelResizer.panelRef}
        id="file-panel"
        className={`right-panel-container${rightPanelOpen ? " right-panel-open" : " right-panel-closed"}${rightPanelFullWidth ? " right-panel-full-width" : ""}${rightPanelResizer.isResizing ? " right-panel-resizing" : ""}`}
        style={{
          "--right-panel-width": `${rightPanelResizer.width}px`,
          display: "flex",
          flexDirection: "column",
          borderLeft: "1px solid var(--border)",
          background: "var(--bg)",
        } as React.CSSProperties}
      >
        {/* Right panel tab bar */}
        <div style={{ display: "flex", alignItems: "center", flexShrink: 0, background: "var(--bg-panel)", borderBottom: "1px solid var(--border)", height: "var(--top-bar-height)" }}>
          <div style={{ flex: 1, overflow: "hidden" }}>
            <TabBar
              tabs={panelTabs}
              activeTabId={activePanelTabId ?? ""}
              onSelectTab={handleSelectPanelTab}
              onCloseTab={handleClosePanelTab}
              onReorderTab={(source, target, after) => setPanelTabOrder(movePanelTab(panelTabs.map((tab) => tab.id), source, target, after))}
            />
          </div>
          {rightPanelOpen && isMobile && (
            <button type="button" className="file-viewer-icon-button"
              title={translate("files.hidePanel")}
              aria-label={translate("files.hidePanel")}
              onClick={closeFilePanel}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M5 5l14 14M19 5L5 19" /></svg>
            </button>
          )}
          {rightPanelOpen && !isMobile && (
            <button type="button" className="file-viewer-icon-button"
              aria-pressed={rightPanelFullWidth}
              title={translate(rightPanelFullWidth ? "files.restorePanelWidth" : "files.expandPanel")}
              aria-label={translate(rightPanelFullWidth ? "files.restorePanelWidth" : "files.expandPanel")}
              onClick={() => setRightPanelExpanded((current) => !current)}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M8 3H3v5M16 21h5v-5M3 3l7 7M21 21l-7-7" /></svg>
            </button>
          )}
          {fileTabs.length > 0 && (
            <button
              type="button"
              className="file-viewer-icon-button"
              onClick={handleCloseAllFileTabs}
              title={translate("files.closeAllTabs")}
              aria-label={translate("files.closeAllTabs")}
              style={{ margin: "0 6px", border: "none" }}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M4 15V5a2 2 0 0 1 2-2h10" />
                <path d="M8 19H6a2 2 0 0 1-2-2" />
                <path d="M8 7h8a2 2 0 0 1 2 2v2" />
                <path d="m13 14 7 7" />
                <path d="m20 14-7 7" />
              </svg>
            </button>
          )}
        </div>

        {/* Only the active viewer is mounted. Lightweight per-tab state is restored on activation. */}
        <div style={{ flex: 1, minHeight: 0, overflow: "hidden", paddingBottom: "env(safe-area-inset-bottom)" }}>
          {!activeTerminalTabId && !activeOverlayTab && activeFileTab?.filePath ? (
            <FileViewer
              key={`${fileWorkspaceGeneration}:${activeFileTab.id}:${activeFileTab.viewerRevision ?? 0}`}
              filePath={activeFileTab.filePath}
              cwd={activeCwd ?? undefined}
              sourceSessionId={activeFileTab.sourceSessionId}
              gitRefreshKey={explorerRefreshKey}
              initialDisplayMode={activeFileTab.initialDisplayMode}
              initialPage={activeFileTab.page}
              initialLines={activeFileTab.lines}
              initialState={activeFileTab.viewerState}
              onStateChange={(viewerState) => handleFileViewerStateChange(
                fileWorkspaceGeneration,
                activeFileTab.id,
                activeFileTab.viewerRevision ?? 0,
                viewerState,
              )}
              watchEnabled={rightPanelOpen}
              quoteActions={rightPanelOpen ? fileQuoteActions : undefined}
              onMentionLines={rightPanelOpen ? handleFileLineMention : undefined}
              onAtMention={handleAtMention}
              onOpenFile={(filePath, target) => handleOpenFile(
                filePath,
                getFileName(filePath),
                { sourceSessionId: activeFileTab.sourceSessionId, target },
              )}
            />
          ) : !activeTerminalTabId && !activeOverlayTab ? (
            <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-dim)", fontSize: 12 }}>
               {translate("files.noneOpen")}
            </div>
          ) : null}
          {terminalTabs.map((tab) => (
            <div key={tab.id} hidden={tab.id !== activeTerminalTabId} style={{ width: "100%", height: "100%" }}>
              <TerminalPanel
                tab={tab}
                active={rightPanelOpen && tab.id === activeTerminalTabId}
                onNew={() => handleNewTerminal(tab.cwd)}
                onRestart={() => setTerminalTabs((tabs) => tabs.map((item) => item.id === tab.id ? { ...item, closing: "restart" } : item))}
                onClosed={() => handleTerminalClosed(tab)}
                onCloseError={() => setTerminalTabs((tabs) => tabs.map((item) => item.id === tab.id ? { ...item, closing: undefined } : item))}
              />
            </div>
          ))}
          {activeOverlayTab?.kind === "server" && (
            <DevServerViewer
              key={activeOverlayTab.serverId}
              serverId={activeOverlayTab.serverId}
              fallbackLabel={activeOverlayTab.label}
            />
          )}
          {activeOverlayTab?.kind === "board" && (
            <TeamBoardViewer
              key={activeOverlayTab.teamId}
              teamId={activeOverlayTab.teamId}
              fallbackLabel={activeOverlayTab.label}
              onOpenMemberSession={handleOpenTeamMemberSession}
            />
          )}
          {activeOverlayTab?.kind === "agent" && activeOverlayTab.side && (
            <SessionChatPanel
              key={activeOverlayTab.sessionId}
              sessionId={activeOverlayTab.sessionId}
              searchTarget={searchTarget?.sessionId === activeOverlayTab.sessionId ? searchTarget : undefined}
              onSearchTargetHandled={handleSearchTargetHandled}
              onSessionEnded={handleSessionEnded}
              running={runningSessionIds.has(activeOverlayTab.sessionId)}
              initialPrompt={sideChatPrompts[activeOverlayTab.sessionId]}
              onInitialPromptConsumed={() => setSideChatPrompts((prev) => {
                if (!(activeOverlayTab.sessionId in prev)) return prev;
                const next = { ...prev };
                delete next[activeOverlayTab.sessionId];
                return next;
              })}
              modelsRefreshKey={modelsRefreshKey}
              notificationController={notificationController}
              onOpenFile={handleOpenLinkedFile}
              onOpenSubagent={handleOpenSubagentTab}
              onSessionForked={(newSessionId, session) => {
                if (isMobile) closeFilePanel();
                handleSessionForked(newSessionId, session);
              }}
              onOpenSettings={openSettingsSection}
              onToolEnd={handleToolEnd}
              onFilesUploaded={handleExplorerRefresh}
              quoteSelectionEnabled={quoteSelectionEnabled}
            />
          )}
          {activeOverlayTab?.kind === "agent" && !activeOverlayTab.side && (
            <SubagentViewer
              key={activeOverlayTab.sessionId}
              sessionId={activeOverlayTab.sessionId}
              fallbackLabel={activeOverlayTab.label}
              running={runningSessionIds.has(activeOverlayTab.sessionId)}
              onOpenFile={handleOpenLinkedFile}
            />
          )}
        </div>
      </div>
    </div>
    <FloatingSessionNotifications
      notifications={floatingNotifications}
      closeLabel={translate("i18n.close")}
      regionLabel={translate("chat.inAppNotifications")}
      openSessionLabel={(title, body) => translate("chat.openNotificationSession", { title, body })}
      onDismiss={dismissNotification}
      onNavigate={openNotificationTarget}
    />
    {toolSettingsOpen && (
      <LazyToolSettingsDialog
        cwd={projectTrustCwd ?? null}
        onClose={() => setToolSettingsOpen(false)}
      />
    )}
    {folderRequest?.key === sessionKey && (
      <LazyDirectoryPicker
        busy={folderRequest.busy}
        error={folderRequest.error}
        onCancel={() => setFolderRequest(null)}
        onSelect={async (path) => {
          setFolderRequest({ ...folderRequest, busy: true, error: undefined });
          try {
            const cwd = await validateSessionDirectory(path);
            if (!isNavigationActive(folderRequest.key)) return;
            setFolderRequest(null);
            startNewSession(cwd, cwd, { topPinOnCreate: folderRequest.topPinOnCreate });
          } catch (error) {
            if (isNavigationActive(folderRequest.key)) {
              setFolderRequest({ ...folderRequest, busy: false, error: errorMessage(error) });
            }
          }
        }}
      />
    )}
    {settingsSection && (
      <SettingsPanel
        cwd={projectTrustCwd}
        notificationController={notificationController}
        sessionId={selectedSession?.id ?? null}
        initialSection={settingsSection}
        openAtHome={settingsOpenAtHome}
        quoteSelectionEnabled={quoteSelectionEnabled}
        onQuoteSelectionChange={handleQuoteSelectionChange}
        onClose={() => {
          setSettingsSection(null);
          setModelsRefreshKey((key) => key + 1);
        }}
        onModelsChanged={() => setModelsRefreshKey((key) => key + 1)}
        onSessionReloaded={bumpSessionKey}
        projectTrust={projectTrust}
        onOpenTrustDialog={openProjectTrustDialog}
        onProjectTrustChanged={handleProjectTrustChanged}
      />
    )}
    {/* After Settings, so it opens above it (z-index 1100 over 1000) when Settings › MCP asks for it. */}
    {projectTrustDialogOpen && projectTrustCwd && (
      <ProjectTrustDialog
        cwd={projectTrustCwd}
        busy={projectTrustBusy}
        error={projectTrustError}
        onCancel={closeProjectTrustDialog}
        onConfirm={() => void handleTrustProject()}
        onStatus={(status) => handleProjectTrustChanged(projectTrustCwd, status)}
      />
    )}
    </OpenSessionContext.Provider>
  );
}
