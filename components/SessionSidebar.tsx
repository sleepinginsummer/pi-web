"use client";

import type { BackgroundActivityMap } from "@/hooks/useRunningSessions";
import { parseUnreadMarks, sameMarksOr, serializeUnreadMarks, UNREAD_SESSIONS_STORAGE_KEY, withoutReadMarks } from "@/lib/unread-markers";
import { useSessionReadReceipt } from "@/hooks/useSessionReadReceipt";
import { useEffect, useState, useCallback, useMemo, useRef, type ReactNode } from "react";
import type { SessionInfo, WorktreeState } from "@/lib/types";
import { countFaviconUnread, syncFaviconBadge } from "@/lib/favicon-badge";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useSessionList } from "@/hooks/useSessionList";
import { prefetchSessionView } from "@/lib/session-view-prefetch";
import { isValidSessionId } from "@/lib/session-file-references-core";
import { requestSessionDelete } from "@/lib/session-delete-client";
import { SidebarSelection, useSidebarBatch } from "./SidebarSelection";
import { useSidebarNavigation } from "@/hooks/useSidebarNavigation";
import { reconcileSessionPreferenceOrder } from "@/lib/sidebar-preference-state";
import type { RunningSessionTransitionEvent } from "@/hooks/useRunningSessionTransitions";
import { loadExplorerOpen, saveExplorerOpen } from "@/lib/file-explorer-state";
import { expandSidebarProject, resolveSidebarProjectMove, groupSidebarProjects, getProjectActivity, getRecentProjects, resolveSidebarProjectPath, sessionsForProject, sidebarProjectPath } from "@/lib/project-groups";
import { portablePathIdentity, samePortablePath } from "@/lib/path-equality";
import { commitCustomProjectSelection } from "@/lib/custom-project-selection";
import { useScrollbarVisibility } from "@/hooks/useScrollbarVisibility";
import { DismissButton } from "./DismissButton";
import type { FileExplorerHandle } from "./FileExplorer";
import { LazyDirectoryPicker, LazyFileExplorer, LazyTeamSidebarSection, LazyTrashPanel, preloadDirectoryPicker } from "./lazy";
import { PinnedSessionsSection, PROJECT_DRAG_TYPE, ProjectSection, type SessionTreeSharedProps } from "./ProjectSection";
import { useReorderDrag } from "@/hooks/useReorderDrag";
import { collectTopPinnedSessionIds } from "@/lib/session-tree";
import { resolveSessionLocateView } from "@/lib/session-locate";
import { SessionSearch } from "./SessionSearch";
import { SidebarRail, type SidebarRailCounts, type SidebarRailView } from "./SidebarRail";
import { buildRailCounts, nextInCycle, resolveSessionBucket, unreadSessionsForView } from "@/lib/sidebar-rail-counts";
import { SidebarMessages } from "./SidebarMessages";
import { useSidebarMessages, type SidebarMessageBucket } from "@/hooks/useSidebarMessages";
import { loadSidebarRailView, saveSidebarRailView } from "@/lib/sidebar-rail-view";
import type { TeamSummary } from "@/lib/team-types";
import { usePolledJson } from "@/hooks/usePolledJson";
import { ensureProviderIconSpriteLoaded } from "@/lib/provider-icon-sprite";
import { SESSION_ROW_HEIGHT } from "@/lib/session-row-metrics";

// Fixed row height for the session list. SessionItem renders at exactly this
// height, so the list can be windowed (only the visible slice is mounted).
const SESSION_LIST_ITEM_HEIGHT = SESSION_ROW_HEIGHT;

interface FileManagerAvailability {
  supported: boolean;
  reason: string | null;
  platform: string;
}

// Server error codes with a translation; any other code is shown verbatim.
const FILE_MANAGER_ERROR_KEYS: Record<string, string> = {
  remote: "sidebar.openInExplorerRemoteOnly",
  "unsupported-platform": "sidebar.openInExplorerUnsupported",
};

export function getSessionListIndices(count: number, scrollTop: number, viewportHeight: number, focusedIndex = -1): number[] {
  const overscan = 8;
  const visibleCount = Math.ceil((viewportHeight || 600) / SESSION_LIST_ITEM_HEIGHT) + overscan * 2;
  const start = Math.max(0, Math.min(Math.floor(scrollTop / SESSION_LIST_ITEM_HEIGHT) - overscan, count - visibleCount));
  const end = Math.min(count, start + visibleCount);
  const indices = Array.from({ length: end - start }, (_, offset) => start + offset);
  // Keep a focused row mounted so scrolling cannot discard an inline rename.
  if (focusedIndex >= 0 && focusedIndex < start) indices.unshift(focusedIndex);
  if (focusedIndex >= end && focusedIndex < count) indices.push(focusedIndex);
  return indices;
}

declare global {
  interface Window {
    piDesktop?: {
      selectDirectory: () => Promise<string | null>;
    };
  }
}

function ToolbarIconButton({
  onClick,
  title,
  disabled,
  skipHover,
  color,
  background = "none",
  marginRight,
  ariaPressed,
  children,
}: {
  onClick: () => void;
  title: string;
  disabled?: boolean;
  skipHover?: boolean;
  color: string;
  background?: string;
  marginRight?: number;
  ariaPressed?: boolean;
  children: ReactNode;
}) {
  const enter = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (disabled || skipHover) return;
    e.currentTarget.style.color = "var(--text-muted)";
    e.currentTarget.style.background = "var(--bg-hover)";
  };
  const leave = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (disabled || skipHover) return;
    e.currentTarget.style.color = color;
    e.currentTarget.style.background = background;
  };
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={title}
      aria-pressed={ariaPressed}
      style={{
        position: "relative",
        display: "flex", alignItems: "center", justifyContent: "center",
        width: 26, height: 26, padding: 0, marginRight,
        background,
        border: "none",
        color,
        cursor: disabled ? "default" : "pointer",
        borderRadius: 5,
        flexShrink: 0,
        opacity: disabled ? 0.6 : 1,
        transition: "color 0.3s, background 0.3s",
      }}
      onMouseEnter={enter}
      onMouseLeave={leave}
    >
      {children}
    </button>
  );
}

interface Props {
  selectedSessionId: string | null;
  /** 新会话转正后、服务端列表扫描到文件前用于立即渲染当前会话。 */
  selectedSession?: SessionInfo | null;
  onSelectSession: (session: SessionInfo, isRestore?: boolean, entryId?: string, blockIndex?: number) => void;
  onSelectSideChat: (session: SessionInfo, entryId?: string, blockIndex?: number) => void;
  onNewSession?: (sessionId: string, cwd: string, options?: { topPinOnCreate?: boolean }) => void;
  autoTopPinSessionIds?: readonly string[];
  onConsumeAutoTopPinSessions?: (sessionIds: readonly string[]) => void;
  initialSessionId?: string | null;
  skipInitialProjectSelection?: boolean;
  onInitialRestoreDone?: () => void;
  refreshKey?: number;
  onSessionDeleted?: (sessionId: string) => void;
  runningSessionIds: ReadonlySet<string>;
  /** 运行中但停在扩展对话框上、等待用户输入的会话。 */
  awaitingInputSessionIds?: ReadonlySet<string>;
  subagentSessionIds?: ReadonlySet<string>;
  /** 后台命令与待触发定时任务，按会话 id；与运行中分开显示。 */
  backgroundActivity?: BackgroundActivityMap;
  startingSessions?: ReadonlyMap<string, string>;
  runningSessionTransitions: RunningSessionTransitionEvent;
  readAt: Readonly<Record<string, number>>;
  getUnreadMarkTime: (id: string) => number;
  /** 服务端时钟的估计：消息时间要和已读回执同域才能判断「别的设备看过没有」。 */
  getServerNow: () => number;
  locateSessionRequest?: { sessionId: string; revision: number } | null;
  selectedCwd?: string | null;
  onCwdChange?: (cwd: string | null, projectRoot?: string | null, projectKey?: string | null) => void;
  worktreeState?: WorktreeState | null;
  onOpenFile?: (filePath: string, fileName: string, options?: { sourceSessionId?: string | null; modeHint?: "diff" }) => void;
  onOpenTerminal?: (cwd: string) => void;
  onOpenTeamBoard?: (teamId: string, teamName: string) => void;
  explorerRefreshKey?: number;
  onExplorerRefresh?: () => void;
  onAtMention?: (relativePath: string, isDir: boolean) => void;
  onAtMentions?: (entries: Array<{ path: string; isDir: boolean }>) => void;
  onFileEntryMoved?: (from: string, to: string) => void;
  onFileEntryDeleted?: (target: string) => void;
  /** Fired when sessions that are not currently selected finish running.
   *  Lets the app play a cross-workspace completion tone. `since`: no earlier
   *  than the poll that last saw them running (a chime claim's bound, #1688). */
  onBackgroundTaskDone?: (sessionIds: string[], since: number) => void;
  /**
   * Sessions that finished while the tab was hidden (#1484): usually the
   * selected one, which `unreadSessionIds` excludes. Counted by the favicon
   * until the tab is opened again; never persisted, never dotted.
   */
  hiddenFinishedSessionIds?: Set<string>;
  onRunningSessionIdsChange?: (ids: Set<string>) => void;
  onSessionsChange?: (sessions: SessionInfo[]) => void;
  /** 导轨底部的齿轮：打开统一设置面板。 */
  onOpenSettings?: () => void;
}

const LAST_CUSTOM_CWD_STORAGE_KEY = "pi-web:last-custom-cwd";

function loadLastCustomCwd(): string {
  if (typeof window === "undefined") return "";
  try {
    return window.localStorage.getItem(LAST_CUSTOM_CWD_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

function saveLastCustomCwd(cwd: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(LAST_CUSTOM_CWD_STORAGE_KEY, cwd);
  } catch {
    // 浏览器隐私模式或存储配额异常不应阻断目录切换。
  }
}

function loadUnreadMarks(): Map<string, number> {
  if (typeof window === "undefined") return new Map();
  try {
    return parseUnreadMarks(window.localStorage.getItem(UNREAD_SESSIONS_STORAGE_KEY));
  } catch {
    return new Map();
  }
}

/** 项目树只展示目录名，完整路径保留在悬浮提示中。 */
function projectName(cwd: string): string {
  const trimmed = cwd.replace(/[\\/]+$/, "");
  return trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1) || trimmed;
}




const EMPTY_SESSION_ID_SET: ReadonlySet<string> = new Set();

function WorktreeProjectList({
  worktrees,
  onMove,
  renderItem,
}: {
  worktrees: readonly string[];
  onMove: (source: string, target: string) => void;
  renderItem: (
    path: string,
    drag: {
      registerRef: (node: HTMLElement | null) => void;
      registerHitRef?: (node: HTMLElement | null) => void;
      style?: React.CSSProperties;
      onDragStart: (path: string, event: React.DragEvent<HTMLDivElement>) => void;
      onDragEnd: () => void;
    },
  ) => ReactNode;
}) {
  const reorder = useReorderDrag({
    dragType: PROJECT_DRAG_TYPE,
    itemIds: worktrees,
    onCommit: onMove,
  });
  return (
    <div
      ref={reorder.containerRef}
      data-worktree-directories
      onDragOver={reorder.handleContainerDragOver}
      onDragLeave={reorder.handleContainerDragLeave}
      onDrop={reorder.handleContainerDrop}
    >
      {worktrees.map((path) => renderItem(path, {
        registerRef: reorder.registerItem(path),
        registerHitRef: reorder.registerHitArea(path),
        style: reorder.getItemStyle(path),
        onDragStart: reorder.startDrag,
        onDragEnd: reorder.endDrag,
      }))}
    </div>
  );
}

export function SessionSidebar({ hiddenFinishedSessionIds, selectedSessionId, selectedSession, onSelectSession, onSelectSideChat, onNewSession, autoTopPinSessionIds, onConsumeAutoTopPinSessions, initialSessionId, skipInitialProjectSelection, onInitialRestoreDone, refreshKey, onSessionDeleted, runningSessionIds, awaitingInputSessionIds: allAwaitingInputSessionIds = EMPTY_SESSION_ID_SET, subagentSessionIds = EMPTY_SESSION_ID_SET, backgroundActivity, startingSessions, runningSessionTransitions, readAt, getUnreadMarkTime, getServerNow, locateSessionRequest, selectedCwd: selectedCwdProp, onCwdChange, worktreeState = null, onOpenFile, onOpenTerminal, onOpenTeamBoard, explorerRefreshKey, onExplorerRefresh, onAtMention, onAtMentions, onFileEntryMoved, onFileEntryDeleted, onSessionsChange, onOpenSettings }: Props) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const {
    sessions: allSessions,
    removeSessions,
    loading,
    error,
    refreshDone: sessionRefreshDone,
    loadSessions,
  } = useSessionList({ refreshKey, onSessionsChange });
  const [sessionDeleteError, setSessionDeleteError] = useState<string | null>(null);
  const {
    preferencesReady,
    sessionOrder,
    pinnedSessionIds: pinnedIds,
    rawTopPinnedSessionIds,
    topPinnedProjectOrder,
    sessionPinColors,
    getProjectOrder,
    moveSession,
    toggleSessionPinned: togglePinned,
    toggleSessionTopPinned,
    setSessionTopPinned,
    moveTopPinnedSession,
    moveTopPinnedProject,
    removeTopPinnedProject,
    setSessionPinColor,
    moveProject,
    collapsedProjects,
    collapsedTopPinnedProjects,
    collapsedTeams,
    setCollapsedGroups,
    projects: knownProjects,
    addProject,
    removeProject,
  } = useSidebarNavigation(allSessions, !loading && !error);
  useEffect(() => {
    // 首次 GET 会替换乐观状态，等它结束再写偏好。等待期间下方的置顶树直接使用待置顶 ID。
    if (!preferencesReady || !autoTopPinSessionIds?.length) return;
    for (const sessionId of autoTopPinSessionIds) {
      setSessionTopPinned(sessionId, true);
    }
    onConsumeAutoTopPinSessions?.(autoTopPinSessionIds);
  }, [autoTopPinSessionIds, onConsumeAutoTopPinSessions, preferencesReady, setSessionTopPinned]);
  const [selectedCwd, setSelectedCwd] = useState<string | null>(null);
  const { data: teamsData, refresh: loadTeams } = usePolledJson<{ teams: TeamSummary[] }>("/api/teams?summary=1", 5_000);
  const teams = useMemo(() => teamsData?.teams ?? [], [teamsData]);
  const teamsRefreshKeyRef = useRef(refreshKey);
  useEffect(() => {
    // 首次读取由轮询 hook 接管；列表刷新或用户操作才显式刷新，避免首屏发两次。
    if (teamsRefreshKeyRef.current === refreshKey) return;
    teamsRefreshKeyRef.current = refreshKey;
    void loadTeams();
  }, [loadTeams, refreshKey]);
  const teamMemberSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const team of teams) {
      for (const member of team.members) ids.add(member.sessionId);
    }
    return ids;
  }, [teams]);
  // Leader 的主动通知与完成计入消息；普通成员的普通跑完不计（团队约定）。
  const leaderSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const team of teams) {
      for (const member of team.members) {
        if (member.role === "leader") ids.add(member.sessionId);
      }
    }
    return ids;
  }, [teams]);
  const [validatedProject, setValidatedProject] = useState<{ cwd: string; projectRoot?: string; projectKey?: string } | null>(null);
  const [projectPendingRemoval, setProjectPendingRemoval] = useState<string | null>(null);
  const [projectRemovalBusy, setProjectRemovalBusy] = useState(false);
  const [projectRemovalError, setProjectRemovalError] = useState<string | null>(null);
  const [customPathOpen, setCustomPathOpen] = useState(false);
  const [customPathValue, setCustomPathValue] = useState("");
  const [customPathError, setCustomPathError] = useState<string | null>(null);
  const [customPathValidating, setCustomPathValidating] = useState(false);
  // 首屏与服务端都显示项目。null 表示还没读本机偏好，不能把首屏默认值写回去。
  const [selectedRailView, setRailView] = useState<SidebarRailView | null>(null);
  const railView = selectedRailView ?? "projects";
  useEffect(() => {
    if (selectedRailView === null) {
      setRailView(loadSidebarRailView());
      return;
    }
    saveSidebarRailView(selectedRailView);
  }, [selectedRailView]);
  const [explorerOpen, setExplorerOpen] = useState(false);
  const shellRef = useRef<HTMLDivElement>(null);
  const explorerSectionRef = useRef<HTMLDivElement>(null);
  // 展开的文件浏览器是浮在列表上的（不把列表顶上去），所以被它盖住的底部会话行原本点不到。
  // 这里把浮层实际高度写成 CSS 变量，列表在底部留出等高的滚动余量：容器高度和位置不变，
  // 最后几行能滚到浮层上方再点。收起时变量归零。
  useEffect(() => {
    const shell = shellRef.current;
    const explorer = explorerSectionRef.current;
    if (!shell || !explorer) return;
    const apply = () => {
      const barHeight = Number.parseFloat(getComputedStyle(shell).getPropertyValue("--explorer-bar-height")) || 36;
      shell.style.setProperty("--explorer-float-padding", `${Math.max(0, explorer.offsetHeight - barHeight)}px`);
    };
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(explorer);
    return () => observer.disconnect();
  }, [explorerOpen, railView, selectedCwdProp, selectedCwd]);
  const [explorerKey, setExplorerKey] = useState(0);
  const [explorerUploadBusy, setExplorerUploadBusy] = useState(false);
  const [fileSearchOpen, setFileSearchOpen] = useState(false);
  const [sessionSearchOpen, setSessionSearchOpen] = useState(false);
  const [sessionSearchQuery, setSessionSearchQuery] = useState("");
  const [openSwipeSessionId, setOpenSwipeSessionId] = useState<string | null>(null);
  const [changesCount, setChangesCount] = useState(0);
  const [changesCollapsed, setChangesCollapsed] = useState(true);
  const [trashOpen, setTrashOpen] = useState(false);
  const [explorerRefreshDone, setExplorerRefreshDone] = useState(false);
  const [fileManager, setFileManager] = useState<FileManagerAvailability | null>(null);
  const [fileManagerError, setFileManagerError] = useState<string | null>(null);
  const [unreadMarks, setUnreadMarks] = useState(loadUnreadMarks);
  // 子代理的等待仍在会话内处理，侧栏角标和标签页图标不催用户处理。
  const awaitingInputSessionIds = useMemo(() => new Set(
    [...allAwaitingInputSessionIds].filter((id) => !subagentSessionIds.has(id)),
  ), [allAwaitingInputSessionIds, subagentSessionIds]);
  const unreadSessionIds = useMemo(() => new Set(
    [...unreadMarks.keys()].filter((id) => !subagentSessionIds.has(id)),
  ), [unreadMarks, subagentSessionIds]);
  const unreadRevisionRef = useRef(0);
  // 轮询只保留一拍的完成时间。消息可能要等团队名单，和未读标记共用本次快照。
  const completionTimesRef = useRef(new Map<string, number>());
  const getCompletionTime = useCallback((id: string) => completionTimesRef.current.get(id) ?? 0, []);
  const explorerRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fileExplorerRef = useRef<FileExplorerHandle>(null);

  // Virtualized session list: only the visible window of rows is mounted.
  const listScrollRef = useRef<HTMLDivElement>(null);
  const explorerScrollRef = useRef<HTMLDivElement>(null);
  useScrollbarVisibility(listScrollRef);
  useScrollbarVisibility(explorerScrollRef, explorerOpen && Boolean(selectedCwdProp || selectedCwd));
  useEffect(() => {
    setExplorerOpen(loadExplorerOpen());
  }, []);

  useEffect(() => {
    if (loading || error) return;
    const existingIds = new Set(allSessions.map((session) => session.id));
    setUnreadMarks((current) => {
      if (current.size === 0) return current;
      const next = new Map([...current].filter(([id]) => existingIds.has(id) && !subagentSessionIds.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [allSessions, error, loading, subagentSessionIds]);

  useEffect(() => {
    let stopped = false;
    const controller = new AbortController();
    const refreshVisibleSessions = async () => {
      if (document.visibilityState !== "visible") return;
      const cwd = selectedCwdProp ?? selectedCwd;
      if (cwd) {
        try {
          const response = await fetch(`/api/git/context?cwd=${encodeURIComponent(cwd)}`, {
            cache: "no-store",
            signal: controller.signal,
          });
          if (!response.ok) console.error("刷新当前 Git 分支失败", await response.text());
        } catch (error) {
          if (!controller.signal.aborted) console.error("刷新当前 Git 分支失败", error);
        }
      }
      if (!stopped) await loadSessions(false);
    };
    const handleVisibilityChange = () => { void refreshVisibleSessions(); };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      stopped = true;
      controller.abort();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [loadSessions, selectedCwd, selectedCwdProp]);
  // Only the server can raise a file-manager window, and only when the browser
  // runs on that same machine. Ask it once so the button can pick the right
  // label (Explorer / Finder / generic) and disable itself when unavailable.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/open-in-explorer")
      .then((res) => res.ok ? res.json() as Promise<FileManagerAvailability> : null)
      .then((data) => { if (!cancelled && data) setFileManager(data); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // A failure belongs to the project it happened on.
  useEffect(() => {
    setFileManagerError(null);
  }, [selectedCwd, selectedCwdProp]);

  const openInFileManager = useCallback(async () => {
    const dir = selectedCwd ?? selectedCwdProp;
    if (!dir) return;
    try {
      const res = await fetch("/api/open-in-explorer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: dir }),
      });
      if (res.ok) {
        setFileManagerError(null);
        return;
      }
      const data = await res.json().catch(() => ({})) as { error?: string };
      setFileManagerError(data.error ?? `HTTP ${res.status}`);
    } catch (error) {
      setFileManagerError(error instanceof Error ? error.message : String(error));
    }
  }, [selectedCwd, selectedCwdProp]);

  const fileManagerLabel = t(
    fileManager?.platform === "darwin"
      ? "sidebar.openInFinder"
      : fileManager?.platform === "win32"
        ? "sidebar.openInExplorer"
        : "sidebar.openInFileManager",
  );
  const fileManagerUnavailable = fileManager?.supported === false;
  const fileManagerErrorMessage = fileManagerError
    ? t(FILE_MANAGER_ERROR_KEYS[fileManagerError] ?? fileManagerError)
    : null;

  // Persist unread markers so they survive a browser refresh before the user
  // has actually opened the completed session.
  useEffect(() => {
    try {
      const value = serializeUnreadMarks(unreadMarks);
      if (value === null) window.localStorage.removeItem(UNREAD_SESSIONS_STORAGE_KEY);
      else if (window.localStorage.getItem(UNREAD_SESSIONS_STORAGE_KEY) !== value) {
        window.localStorage.setItem(UNREAD_SESSIONS_STORAGE_KEY, value);
      }
    } catch { /* 浏览器存储不可用时仍可在当前页面标记。 */ }
  }, [unreadMarks]);

  // Another tab's read or mark-unread of the same session: its localStorage
  // write is the only cross-tab notice there is, and the browser fires the
  // storage event only in the tabs that did not write. Without adopting the
  // written set here, a session read in the other tab keeps its dot in this
  // one, and this tab's next local write would persist the stale marker
  // again, resurrecting it everywhere after a refresh.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== UNREAD_SESSIONS_STORAGE_KEY) return;
      const marks = parseUnreadMarks(event.newValue);
      for (const id of marks.keys()) if (subagentSessionIds.has(id)) marks.delete(id);
      setUnreadMarks((previous) => sameMarksOr(previous, marks));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [subagentSessionIds]);

  // 与会话列表并行预热品牌图标精灵表，首屏会话行挂载时即可同步复用页内符号。
  useEffect(() => {
    void ensureProviderIconSpriteLoaded();
  }, []);



  useEffect(() => {
    setUnreadMarks((prev) => {
      if (![...runningSessionIds].some((sessionId) => prev.has(sessionId))) return prev;
      const next = new Map(prev);
      runningSessionIds.forEach((sessionId) => next.delete(sessionId));
      return next;
    });
  }, [runningSessionIds]);

  // The tab strip's favicon mirrors what the rows show (#1483): a persistent
  // badge after the completion sound fades, cleared the same way the blue dot is.
  // Sessions that finished while the tab was hidden count too (#1484): the rows
  // exclude the selected session ("already looking"), which is false while hidden.
  useEffect(() => {
    syncFaviconBadge({
      awaiting: awaitingInputSessionIds.size,
      unread: countFaviconUnread(unreadSessionIds, hiddenFinishedSessionIds),
    });
  }, [awaitingInputSessionIds, unreadSessionIds, hiddenFinishedSessionIds]);

  useEffect(() => {
    if (runningSessionTransitions.revision <= unreadRevisionRef.current) return;
    unreadRevisionRef.current = runningSessionTransitions.revision;
    const { completedInBackground, started } = runningSessionTransitions;
    if (completedInBackground.length > 0) {
      const times = new Map(completedInBackground.map((id) => [id, getUnreadMarkTime(id) || getServerNow()]));
      completionTimesRef.current = times;
      setUnreadMarks((previous) => {
        const next = new Map(previous);
        for (const [sessionId, time] of times) {
          if (!subagentSessionIds.has(sessionId)) next.set(sessionId, time);
        }
        return withoutReadMarks(next, readAt);
      });
    }
    // 新会话开始运行或后台会话完成时刷新列表；当前会话完成由 ChatWindow 刷新。
    if (completedInBackground.length > 0 || started.length > 0) void loadSessions(false);
  }, [getServerNow, getUnreadMarkTime, loadSessions, readAt, runningSessionTransitions, subagentSessionIds]);

  useEffect(() => {
    setUnreadMarks((previous) => withoutReadMarks(previous, readAt));
  }, [readAt]);

  useSessionReadReceipt(
    selectedSessionId,
    selectedSessionId !== null && runningSessionIds.has(selectedSessionId),
    allSessions.find((session) => session.id === selectedSessionId)?.modified
      ?? (selectedSession?.id === selectedSessionId ? selectedSession?.modified : undefined),
    selectedSessionId && Object.hasOwn(readAt, selectedSessionId) ? readAt[selectedSessionId] : undefined,
    selectedSessionId !== null ? unreadMarks.get(selectedSessionId) : undefined,
    // 停在「等你回答」上的会话仍算运行中，但用户看到的就是要回答的问题：这时也要写回执，
    // 否则另一台设备打开它看过之后，这边的黄点消息永远不会跟着已读。
    selectedSessionId !== null && awaitingInputSessionIds.has(selectedSessionId),
  );

  useEffect(() => {
    if (explorerRefreshKey !== undefined) setExplorerKey((k) => k + 1);
  }, [explorerRefreshKey]);


  const restoredRef = useRef(false);
  // 直达链接已给出目标。正文和列表摘要并行，只有列表确认会话存在才选中。
  // 复用悬停预取的去重与失效机制，手动切换和非标准旧 ID 仍走原入口。
  useEffect(() => {
    if (initialSessionId && !restoredRef.current && !skipInitialProjectSelection && isValidSessionId(initialSessionId)) {
      prefetchSessionView(initialSessionId);
    }
  }, [initialSessionId, skipInitialProjectSelection]);

  /** Resolve the project root for a cwd from the freshest data available */
  const projectRootFor = useCallback((cwd: string | null): string | null => {
    if (!cwd) return null;
    if (validatedProject?.cwd === cwd) return validatedProject.projectRoot ?? cwd;
    if (worktreeState && worktreeState.forCwd === cwd) return worktreeState.projectRoot;
    // Any path in the loaded worktree list belongs to that project — covers
    // worktrees without sessions, so switching to them keeps the row mounted.
    if (worktreeState?.worktrees.some((w) => w.path === cwd)) return worktreeState.projectRoot;
    const match = allSessions.find((s) => s.cwd === cwd);
    return match?.projectRoot ?? cwd;
  }, [validatedProject, worktreeState, allSessions]);

  const projectKeyFor = useCallback((cwd: string | null): string | null => {
    if (!cwd) return null;
    if (validatedProject?.cwd === cwd) return validatedProject.projectKey ?? validatedProject.projectRoot ?? cwd;
    const match = allSessions.find((session) => session.cwd === cwd);
    return match?.projectKey ?? match?.projectRoot ?? projectRootFor(cwd);
  }, [allSessions, projectRootFor, validatedProject]);


  // Notify parent only when the effective cwd actually changes (not when
  // projectRootFor identity changes due to session/worktree refreshes).
  const lastNotifiedCwdRef = useRef<string | null>(null);
  useEffect(() => {
    if (lastNotifiedCwdRef.current === selectedCwd) return;
    lastNotifiedCwdRef.current = selectedCwd;
    onCwdChange?.(selectedCwd, projectRootFor(selectedCwd), projectKeyFor(selectedCwd));
  }, [selectedCwd, onCwdChange, projectKeyFor, projectRootFor]);

  // Sync the worktree switcher to the selected session's cwd. Sessions of all
  // worktrees in a project share one list, so clicking a session from another
  // worktree should move the effective cwd there. Only fires when the prop
  // value changes, so a manual switcher change is not snapped back.
  const lastSyncedCwdPropRef = useRef<string | null>(null);
  useEffect(() => {
    if (selectedCwdProp && selectedCwdProp !== lastSyncedCwdPropRef.current) {
      lastSyncedCwdPropRef.current = selectedCwdProp;
      setSelectedCwd(selectedCwdProp);
    }
  }, [selectedCwdProp]);


  // Auto-select cwd and restore session from URL on first load
  useEffect(() => {
    if (allSessions.length === 0 || skipInitialProjectSelection) return;

    if (selectedCwd === null) {
      // If restoring a session, set cwd to match that session
      if (initialSessionId && !restoredRef.current) {
        restoredRef.current = true;
        const target = allSessions.find((s) => s.id === initialSessionId);
        if (target) {
          setSelectedCwd(target.cwd);
          onSelectSession(target, true);
          return;
        }
        // Session not found — notify parent so it can show the placeholder
        onInitialRestoreDone?.();
      }
      const projects = getRecentProjects(allSessions);
      if (projects.length > 0) setSelectedCwd(projects[0]);
    }
  }, [allSessions, selectedCwd, initialSessionId, skipInitialProjectSelection, onSelectSession, onInitialRestoreDone]);

  const commitCustomPath = useCallback(async (candidate?: string) => {
    const path = (candidate ?? customPathValue).trim();
    if (!path || customPathValidating) return;

    setCustomPathValidating(true);
    setCustomPathError(null);
    try {
      await commitCustomProjectSelection(path, {
        existingProjects: [...knownProjects, ...getRecentProjects(allSessions)],
        validateProject: async (candidate) => {
          const validateResponse = await fetch("/api/cwd/validate", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cwd: candidate }),
          });
          const validated = await validateResponse.json().catch(() => ({})) as {
            cwd?: string;
            projectRoot?: string;
            projectKey?: string;
            error?: string;
          };
          if (!validateResponse.ok || !validated.cwd) {
            throw new Error(validated.error ?? `HTTP ${validateResponse.status}`);
          }
          return {
            cwd: validated.cwd,
            projectRoot: validated.projectRoot,
            projectKey: validated.projectKey,
          };
        },
        installValidatedProject: setValidatedProject,
        addProject,
        selectCwd: setSelectedCwd,
        commitSelection: (cwd) => {
          saveLastCustomCwd(cwd);
          setCustomPathValue(cwd);
          setCustomPathOpen(false);
        },
      });
    } catch (e) {
      setCustomPathError(e instanceof Error ? e.message : String(e));
    } finally {
      setCustomPathValidating(false);
    }
  }, [addProject, allSessions, customPathValue, customPathValidating, knownProjects]);

  useEffect(() => {
    if (loading) return;
    let idle: number | undefined;
    let timer: number | undefined;
    const frame = window.requestAnimationFrame(() => {
      if (typeof window.requestIdleCallback === "function") {
        idle = window.requestIdleCallback(preloadDirectoryPicker);
      } else {
        timer = window.setTimeout(preloadDirectoryPicker, 200);
      }
    });
    return () => {
      window.cancelAnimationFrame(frame);
      if (idle !== undefined) window.cancelIdleCallback(idle);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [loading]);

  const handleCustomPathClick = useCallback(() => {
    setCustomPathValue(loadLastCustomCwd());
    setCustomPathOpen(true);
    setCustomPathError(null);
  }, []);
  // Clicking a session moves the effective cwd to that session's worktree.
  // Done on the click path (not via the selectedCwd prop sync) so it also
  // works when the prop value won't change — e.g. re-clicking the already
  // open session after manually switching worktrees.
  const handleSelectSessionFromList = useCallback((s: SessionInfo, entryId?: string, blockIndex?: number) => {
    setOpenSwipeSessionId(null);
    // 当前会话同样交给导航层：它不会重开会话，只收起移动端抽屉并把侧栏定位过去。
    if (s.cwd) setSelectedCwd(s.cwd);
    if (!s.path) return;
    onSelectSession(s, false, entryId, blockIndex);
  }, [onSelectSession]);

  const handleNewSession = useCallback((cwd: string, options?: { topPinOnCreate?: boolean }) => {
    setSelectedCwd(cwd);
    onNewSession?.(cwd, cwd, options);
  }, [onNewSession]);

  const visibleSessions = useMemo(
    () => selectedSession && !allSessions.some((session) => session.id === selectedSession.id)
      ? [selectedSession, ...allSessions]
      : allSessions,
    [allSessions, selectedSession],
  );
  // 新建会话在列表接口收录前也要参与排序，避免未登记的行被排到末尾。
  const visibleSessionOrder = useMemo(
    () => reconcileSessionPreferenceOrder(visibleSessions, sessionOrder),
    [sessionOrder, visibleSessions],
  );
  // 新建置顶会话在列表接口收录前也要归入置顶区，避免先闪到普通项目列表。
  const visibleTopPinnedSessionIds = useMemo(() => {
    const existing = new Set(visibleSessions.map((session) => session.id));
    // 创建和定位会在同一帧到达。待置顶的会话在偏好写入前就应进入置顶树。
    const ids = autoTopPinSessionIds?.length
      ? [...new Set([...rawTopPinnedSessionIds, ...autoTopPinSessionIds])]
      : rawTopPinnedSessionIds;
    return ids.filter((id) => existing.has(id));
  }, [autoTopPinSessionIds, rawTopPinnedSessionIds, visibleSessions]);
  const visibleTopPinnedSessionIdSet = useMemo(
    () => new Set(visibleTopPinnedSessionIds),
    [visibleTopPinnedSessionIds],
  );
  const topPinnedIds = useMemo(
    () => collectTopPinnedSessionIds(visibleSessions, visibleTopPinnedSessionIdSet),
    [visibleTopPinnedSessionIdSet, visibleSessions],
  );
  const topPinnedSessions = useMemo(
    () => (topPinnedIds.size > 0 ? visibleSessions.filter((session) => topPinnedIds.has(session.id)) : []),
    [topPinnedIds, visibleSessions],
  );
  const selectedProject = resolveSidebarProjectPath(visibleSessions, selectedCwd, {
    projectRoot: projectRootFor(selectedCwd),
    worktrees: worktreeState?.worktrees,
  });
  const projectActivity = useMemo(
    // 项目行只列未置顶、非团队的会话，活动计数用同一口径：置顶会话的未读只点亮「置顶」，
    // 否则项目行上会多出一个点开找不到对应会话的号。
    () => getProjectActivity(
      visibleSessions,
      runningSessionIds,
      unreadSessionIds,
      (sessionId) => !topPinnedIds.has(sessionId) && !teamMemberSessionIds.has(sessionId),
    ),
    [runningSessionIds, unreadSessionIds, visibleSessions, topPinnedIds, teamMemberSessionIds],
  );
  const hasOtherWorkspaceActivity = useMemo(
    () => projectActivity.hasActivityOutside(selectedProject),
    [projectActivity, selectedProject],
  );
  const visibleProjects = useMemo(() => getProjectOrder([
    ...(selectedProject ? [selectedProject] : []),
    ...getRecentProjects(visibleSessions),
    ...knownProjects,
  ]), [selectedProject, visibleSessions, knownProjects, getProjectOrder]);
  const projectGroups = useMemo(
    () => groupSidebarProjects(visibleProjects, visibleSessions, worktreeState, getProjectOrder),
    [visibleProjects, visibleSessions, worktreeState, getProjectOrder],
  );
  const projectGroupPaths = useMemo(() => projectGroups.map((group) => group.path), [projectGroups]);

  // 会话归属只有一套实现：置顶（项目内 Pin 与顶部置顶区）优先，其次团队，最后项目。
  // 置顶是用户显式的归类，同一个会话不该再在原分组里重复计数。
  const sessionBucketInput = useMemo(() => ({
    pinnedSessionIds: pinnedIds,
    topPinnedSessionIds: topPinnedIds,
    teamSessionIds: teamMemberSessionIds,
  }), [pinnedIds, topPinnedIds, teamMemberSessionIds]);
  const resolveMessageBucket = useCallback((sessionId: string): SidebarMessageBucket => (
    resolveSessionBucket(sessionId, sessionBucketInput)
  ), [sessionBucketInput]);

  const describeMessageSession = useCallback((session: SessionInfo | undefined) => ({
    title: session?.name || session?.firstMessage || session?.id || "",
    project: session ? projectName(sidebarProjectPath(session)) : "",
  }), []);

  // 消息记录里的会话名与项目名是建记录那一刻的快照：新会话当时还叫不出名字，项目也可能是空的。
  // 会话还在就按当前数据展示，快照只留给已归档/删除的历史行。
  const messageSessionsById = useMemo(
    () => new Map(visibleSessions.map((session) => [session.id, session])),
    [visibleSessions],
  );
  const describeLiveMessageSession = useCallback((sessionId: string) => {
    const session = messageSessionsById.get(sessionId);
    return session ? describeMessageSession(session) : null;
  }, [describeMessageSession, messageSessionsById]);
  // 会话归档/删除后消息记录还在：这些行只当历史留着，灰掉并且不响应点击。
  // 列表还没读完（首次加载或出错）时不判存档，否则所有行会先灰一下。
  const knownSessionIds = useMemo(() => new Set(visibleSessions.map((session) => session.id)), [visibleSessions]);
  const sessionAvailableForMessages = useCallback(
    (sessionId: string) => loading || Boolean(error) || knownSessionIds.has(sessionId),
    [error, knownSessionIds, loading],
  );
  const sidebarMessages = useSidebarMessages({
    sessions: visibleSessions,
    unreadSessionIds,
    unreadMarks,
    getUnreadMarkTime: getCompletionTime,
    awaitingInputSessionIds: allAwaitingInputSessionIds,
    subagentSessionIds,
    completedTransitions: runningSessionTransitions,
    teamMemberSessionIds,
    leaderSessionIds,
    teamsReady: teamsData !== null,
    selectedSessionId,
    readAt,
    getServerNow,
    resolveBucket: resolveMessageBucket,
    describeSession: describeMessageSession,
  });

  // 导轨角标：消息视图红点是未读消息条数，置顶/团队/项目是未读会话数；
  // 黄点=等你回答的会话；蓝圈=有运行中的会话（消息视图不显示）。
  const railCounts = useMemo<SidebarRailCounts>(() => buildRailCounts({
    messages: sidebarMessages.messages,
    pinnedSessionIds: pinnedIds,
    topPinnedSessionIds: topPinnedIds,
    teamSessionIds: teamMemberSessionIds,
    awaitingInputSessionIds,
    runningSessionIds,
  }), [sidebarMessages.messages, pinnedIds, topPinnedIds, teamMemberSessionIds, awaitingInputSessionIds, runningSessionIds]);

  const batch = useSidebarBatch(railView, visibleSessions, teams, (removed, message) => {
    setSessionDeleteError(message);
    if (removed.length) {
      removeSessions(removed);
      for (const id of removed) onSessionDeleted?.(id);
    }
    void loadTeams();
    void loadSessions(false);
  });
  const { toggleMode } = batch;
  const toggleBatchMode = useCallback((id?: string) => {
    setSessionSearchOpen(false);
    setSessionSearchQuery("");
    setSessionDeleteError(null);
    toggleMode(id);
  }, [toggleMode]);
  const railTitle = railView === "messages"
    ? t("sidebar.messages")
    : railView === "pinned"
      ? t("sidebar.pinned")
      : railView === "teams"
        ? t("teams.sectionTitle")
        : t("sidebar.projects");
  const railCount = railView === "projects"
    ? visibleProjects.length
    : railView === "pinned"
      ? topPinnedSessions.length
      : railView === "teams"
        ? teams.length
        : sidebarMessages.unreadCount + railCounts.messages.ask;

  const handleMoveSidebarProject = useCallback((source: string, target: string) => {
    const move = resolveSidebarProjectMove(projectGroups, source, target);
    if (move) moveProject(move.source, move.target, move.visibleIds);
  }, [moveProject, projectGroups]);
  const projectReorder = useReorderDrag({
    dragType: PROJECT_DRAG_TYPE,
    itemIds: projectGroupPaths,
    onCommit: handleMoveSidebarProject,
  });
  const selectedParentProject = projectGroups.find((group) => group.worktrees.some((path) => samePortablePath(path, selectedProject ?? "")))?.path;
  // 折叠状态由服务端偏好持有：展开就是把目标项目从折叠集合里按显式目标值移除。
  const openProject = useCallback((path: string, groups = projectGroups) => {
    const next = expandSidebarProject(groups, new Set(collapsedProjects), path);
    const opened = [...collapsedProjects].filter((identity) => !next.has(identity));
    if (opened.length > 0) setCollapsedGroups("project", opened, false);
  }, [collapsedProjects, projectGroups, setCollapsedGroups]);
  // 切换父项目时展开一次；依赖 recent 回调会让用户手动折叠当前项目后又被这里展开。
  const openProjectRef = useRef(openProject);
  openProjectRef.current = openProject;
  useEffect(() => {
    if (!selectedParentProject) return;
    openProjectRef.current(selectedParentProject, [{ path: selectedParentProject, worktrees: [] }]);
  }, [selectedParentProject]);

  // 「定位到当前会话」：本地生成的定位请求优先于通知带来的请求，树组件负责展开与滚动。
  const [manualLocate, setManualLocate] = useState<{ sessionId: string; revision: number } | null>(null);
  useEffect(() => {
    // 新的通知定位请求到达后交回给 props，避免本地请求把它挡住。
    setManualLocate(null);
  }, [locateSessionRequest]);
  const effectiveLocateRequest = manualLocate ?? locateSessionRequest;
  const handledProjectLocateRevisionRef = useRef<number | null>(null);
  useEffect(() => {
    if (!effectiveLocateRequest || handledProjectLocateRevisionRef.current === effectiveLocateRequest.revision) return;
    const targetSession = visibleSessions.find((session) => session.id === effectiveLocateRequest.sessionId);
    if (!targetSession) return;
    // 视图是互斥挂载的：先把侧栏切到目标所属视图，否则目标会话树根本没渲染，滚动定位无从执行。
    const targetView = resolveSessionLocateView({
      topPinned: topPinnedIds.has(targetSession.id),
      teamMember: teamMemberSessionIds.has(targetSession.id),
      preferencesReady,
    });
    // 首份偏好未返回时还不知道它是不是顶部置顶：保持请求未处理，等偏好落地或明确失败后再判。
    // 直接按空集合算会永久消费掉 revision，侧栏就停在项目页不回来了。
    if (!targetView) return;
    if (targetView !== railView) setRailView(targetView);
    if (targetView === "projects") {
      const targetProject = sidebarProjectPath(targetSession);
      const projectVisible = projectGroups.some((group) => samePortablePath(group.path, targetProject)
        || group.worktrees.some((path) => samePortablePath(path, targetProject)));
      if (!projectVisible) return;
      openProject(targetProject);
    } else if (targetView === "teams" && manualLocate) {
      // 团队成员不在会话树里，手动定位要等视图挂载后直接滚到该行。
      requestAnimationFrame(() => {
        const row = listScrollRef.current?.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(targetSession.id)}"]`);
        row?.scrollIntoView({ block: "center", behavior: "auto" });
      });
    }
    handledProjectLocateRevisionRef.current = effectiveLocateRequest.revision;
  }, [effectiveLocateRequest, manualLocate, openProject, preferencesReady, projectGroups, topPinnedIds, teamMemberSessionIds, railView, visibleSessions]);

  // 双击导轨红点：在该视图的未读会话里依次打开下一个，到底回到第一个。
  // 游标按视图分开记，切换视图不会串到别人的序列上。
  const unreadJumpCursorRef = useRef<Partial<Record<SidebarRailView, string>>>({});
  const handleJumpToNextUnread = useCallback((view: SidebarRailView) => {
    const unreadSessionIds = new Set(
      sidebarMessages.messages
        .filter((message) => !message.read && message.kind !== "ask")
        .map((message) => message.sessionId),
    );
    const candidates = unreadSessionsForView({
      sessionIds: visibleSessions.map((session) => session.id),
      unreadSessionIds,
      view,
      bucketOf: resolveMessageBucket,
    });
    const nextId = nextInCycle(candidates, unreadJumpCursorRef.current[view] ?? null);
    if (!nextId) return;
    unreadJumpCursorRef.current[view] = nextId;
    const target = visibleSessions.find((session) => session.id === nextId);
    if (!target) return;
    // 消息视图不是会话树：打开会话后由定位切到它真正所在的视图，这里不主动切过去，
    // 免得先闪一下消息列表再被覆盖。置顶 / 团队 / 项目则直接切到该项。
    if (view !== "messages" && view !== railView) setRailView(view);
    if (view === "projects") openProject(sidebarProjectPath(target));
    onSelectSession(target);
  }, [sidebarMessages.messages, visibleSessions, resolveMessageBucket, railView, openProject, onSelectSession]);

  const handleLocateCurrentSession = useCallback(() => {
    if (!selectedSessionId) return;
    // 和通知共用定位流程，首份偏好还在路上时也保留这次点击。
    setManualLocate({ sessionId: selectedSessionId, revision: Date.now() });
  }, [selectedSessionId]);

  const handleRemoveProject = useCallback(async () => {
    if (!projectPendingRemoval || projectRemovalBusy) return;

    setProjectRemovalBusy(true);
    setProjectRemovalError(null);
    const sessions = sessionsForProject(allSessions, projectPendingRemoval);
    try {
      for (const session of sessions) {
        const failure = await requestSessionDelete(session.id).catch((cause: unknown) => {
          throw new Error(t("sidebar.deleteUnconfirmed"), { cause });
        });
        if (failure && failure.status !== 404) throw new Error(failure.error);
        onSessionDeleted?.(session.id);
      }

      await removeProject(projectPendingRemoval);

      removeSessions(sessions.map((session) => session.id));
      // 折叠记录由 remove_projects 在同一份偏好里清理，这里不再单独处理。
      if (selectedProject === projectPendingRemoval) {
        const nextProject = visibleProjects.find((project) => project !== projectPendingRemoval);
        if (nextProject) await commitCustomPath(nextProject);
        else setSelectedCwd(null);
      }
      setProjectPendingRemoval(null);
    } catch (cause) {
      console.error("移除项目目录失败", cause);
      setProjectRemovalError(cause instanceof Error ? cause.message : String(cause));
      await loadSessions(false);
    } finally {
      setProjectRemovalBusy(false);
    }
  }, [allSessions, commitCustomPath, loadSessions, onSessionDeleted, projectPendingRemoval, projectRemovalBusy, removeProject, removeSessions, selectedProject, t, visibleProjects]);

  return (
    <div className="sidebar-shell" ref={shellRef}>
      {!isMobile && (
        <SidebarRail
          view={railView}
          counts={railCounts}
          onChange={setRailView}
          onOpenTrash={() => setTrashOpen(true)}
          onOpenSettings={() => onOpenSettings?.()}
          onUnreadDoubleClick={handleJumpToNextUnread}
          brand={<div className="sidebar-rail-brand" title={`Pi Web ${process.env.NEXT_PUBLIC_APP_VERSION ?? ""}`.trim()}>Pi</div>}
        />
      )}
      <div className="sidebar-panel">
      {customPathOpen && (
        <LazyDirectoryPicker
          initialPath={customPathValue || undefined}
          busy={customPathValidating}
          error={customPathError}
          onCancel={() => {
            setCustomPathOpen(false);
            setCustomPathError(null);
          }}
          onSelect={(path) => void commitCustomPath(path)}
        />
      )}
      {trashOpen && (
        <LazyTrashPanel
          onClose={() => setTrashOpen(false)}
          // 恢复后保持面板打开，便于连续恢复多个会话；侧边栏同步刷新
          onRestored={() => loadSessions()}
        />
      )}
      {projectPendingRemoval && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="remove-project-title"
          style={{ position: "fixed", inset: 0, zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16, background: "rgba(0,0,0,0.42)" }}
          onClick={(event) => {
            if (event.target === event.currentTarget && !projectRemovalBusy) setProjectPendingRemoval(null);
          }}
        >
          <div style={{ width: 380, maxWidth: "100%", padding: 18, border: "1px solid var(--border)", borderRadius: 8, background: "var(--bg)", boxShadow: "0 16px 48px rgba(0,0,0,0.28)" }}>
            <h2 id="remove-project-title" style={{ margin: 0, color: "var(--text)", fontSize: 15, lineHeight: 1.4 }}>
              {t("sidebar.removeProjectTitle", { name: projectName(projectPendingRemoval) })}
            </h2>
            <p style={{ margin: "8px 0 0", color: "var(--text-muted)", fontSize: 12, lineHeight: 1.6 }}>
              {t("sidebar.removeProjectDescription", { count: sessionsForProject(allSessions, projectPendingRemoval).length })}
            </p>
            {projectRemovalError && (
              <p role="alert" style={{ margin: "8px 0 0", color: "#ef4444", fontSize: 11, overflowWrap: "anywhere" }}>{projectRemovalError}</p>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 16 }}>
              <button type="button" disabled={projectRemovalBusy} onClick={() => setProjectPendingRemoval(null)} style={{ height: 32, padding: "0 12px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-hover)", color: "var(--text-muted)", cursor: projectRemovalBusy ? "default" : "pointer" }}>
                {t("sidebar.cancel")}
              </button>
              <button type="button" disabled={projectRemovalBusy} onClick={() => void handleRemoveProject()} style={{ height: 32, padding: "0 12px", border: 0, borderRadius: 6, background: "#dc2626", color: "#fff", fontWeight: 600, cursor: projectRemovalBusy ? "default" : "pointer", opacity: projectRemovalBusy ? 0.65 : 1 }}>
                {projectRemovalBusy ? t("sidebar.removingProject") : t("sidebar.removeProject")}
              </button>
            </div>
          </div>
        </div>
      )}
      {isMobile && (
        <SidebarRail
          variant="horizontal"
          view={railView}
          counts={railCounts}
          onChange={setRailView}
          onOpenTrash={() => setTrashOpen(true)}
          onOpenSettings={() => onOpenSettings?.()}
          onUnreadDoubleClick={handleJumpToNextUnread}
        />
      )}
      <div className="sidebar-panel-head">
        <div className="sidebar-panel-title">
          <h2>{railTitle}</h2>
          <span className="sidebar-panel-count">{railCount}</span>
          {hasOtherWorkspaceActivity && (
            <span className="sidebar-panel-activity" title={t("sidebar.newActivity")} aria-label={t("sidebar.newActivity")} />
          )}
        </div>
        <div className="sidebar-panel-actions">
          {railView !== "messages" && (
            <button type="button" className={`sidebar-header-icon-btn${batch.selection ? " is-active" : ""}`}
              disabled={batch.busy} aria-pressed={!!batch.selection}
              title={t("sidebar.batchSelect")} aria-label={t("sidebar.batchSelect")}
              onClick={() => toggleBatchMode()}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m2 6 2 2 4-5M11 6h11M2 16l2 2 4-5M11 16h11" />
              </svg>
            </button>
          )}
          <button
            type="button"
            onClick={handleLocateCurrentSession}
            className="sidebar-header-icon-btn"
            disabled={!selectedSessionId}
            title={t("sidebar.locateCurrent")}
            aria-label={t("sidebar.locateCurrent")}
            style={{ opacity: selectedSessionId ? 1 : 0.45, cursor: selectedSessionId ? "pointer" : "default" }}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="6" />
              <circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none" />
              <line x1="12" y1="2" x2="12" y2="5" />
              <line x1="12" y1="19" x2="12" y2="22" />
              <line x1="2" y1="12" x2="5" y2="12" />
              <line x1="19" y1="12" x2="22" y2="12" />
            </svg>
          </button>
          <button
            type="button"
            disabled={batch.busy}
            onClick={() => {
              if (batch.selection) batch.toggleMode();
              setSessionSearchOpen((open) => !open);
            }}
            className={`sidebar-header-icon-btn${sessionSearchOpen ? " is-active" : ""}`}
            title={t("sidebar.toggleSessionSearch")}
            aria-label={t("sidebar.toggleSessionSearch")}
            aria-expanded={sessionSearchOpen}
            aria-controls="session-search-input"
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" />
            </svg>
          </button>
          <button
            type="button"
            onClick={() => loadSessions(false)}
            className={`sidebar-header-icon-btn${sessionRefreshDone ? " is-done" : ""}`}
            title={t("sidebar.refresh")}
          >
            {sessionRefreshDone ? (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#4ade80" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            ) : (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                <path d="M3 3v5h5" />
              </svg>
            )}
          </button>
          {railView === "projects" && (
            <button
              type="button"
              onMouseEnter={preloadDirectoryPicker}
              onFocus={preloadDirectoryPicker}
              onClick={handleCustomPathClick}
              className="sidebar-header-icon-btn"
              title={t("sidebar.customPath")}
              aria-label={t("sidebar.customPath")}
            >
              <svg width="13" height="13" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round">
                <line x1="6" y1="1" x2="6" y2="11" />
                <line x1="1" y1="6" x2="11" y2="6" />
              </svg>
            </button>
          )}
        </div>
      </div>
      {batch.controls}

      {sessionSearchOpen && (
        <div className="sidebar-search-bar">
          <input
            id="session-search-input"
            type="search"
            autoFocus
            value={sessionSearchQuery}
            maxLength={200}
            aria-label={t("sidebar.searchSessions")}
            placeholder={t("sidebar.searchSessions")}
            onChange={(event) => setSessionSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.stopPropagation();
              setSessionSearchQuery("");
            }}
            className="sidebar-search-input"
          />
        </div>
      )}

      {sessionDeleteError && (
        <div role="alert" style={{ display: "flex", gap: 6, alignItems: "flex-start", padding: "6px 12px", fontSize: 12, color: "var(--ansi-red)" }}>
          <span style={{ flex: 1, overflowWrap: "anywhere" }}>{sessionDeleteError}</span>
          <DismissButton onClick={() => setSessionDeleteError(null)} title={t("sidebar.dismiss")} />
        </div>
      )}
      <SidebarSelection.Provider value={batch.selection ?? toggleBatchMode}>
      <SessionSearch
        open={sessionSearchOpen}
        query={sessionSearchQuery}
        refreshKey={refreshKey ?? null}
        selectedSessionId={selectedSessionId}
        onSelectSession={handleSelectSessionFromList}
        onSelectSideChat={onSelectSideChat}
        sessions={visibleSessions}
      >
      {/* 项目目录与会话组成同一棵导航树。 */}
      <div
        className="sidebar-session-list-wrap"
        style={{ flex: "1 1 auto", minHeight: 0 }}
      >
      <div data-session-scroll ref={listScrollRef} className="scrollbar-subtle" style={{ flex: "1 1 0", overflowY: "auto", padding: "0 0 calc(12px + var(--explorer-float-padding, 0px))", minHeight: 0 }}>
        {loading && (
          <div style={{ padding: "16px 14px", color: "var(--text-muted)", fontSize: 12 }}>
            {t("sidebar.loading")}
          </div>
        )}
        {error && (
          <div style={{ padding: "12px 14px", color: "#f87171", fontSize: 12 }}>
            {error}
          </div>
        )}
        {railView === "projects" && !loading && !error && visibleProjects.length === 0 && (
          <div style={{ padding: "16px 14px", color: "var(--text-muted)", fontSize: 12 }}>
            {t("sidebar.selectProject")}
          </div>
        )}
        {(() => {
          const sharedTreeProps: SessionTreeSharedProps = {
            selectedSessionId,
            runningSessionIds,
            awaitingInputSessionIds,
            backgroundActivity,
            startingSessions,
            unreadSessionIds,
            pinnedSessionIds: pinnedIds,
            topPinnedSessionIds: visibleTopPinnedSessionIdSet,
            sessionPinColors,
            locateSessionRequest: effectiveLocateRequest,
            isMobile,
            openSwipeSessionId,
            onOpenSwipeSessionChange: (sessionId, open) => setOpenSwipeSessionId(open ? sessionId : null),
            onSelectSession: handleSelectSessionFromList,
            onRenamed: loadSessions,
            onMoveSession: moveSession,
            onToggleTopPinned: toggleSessionTopPinned,
            onTogglePinned: togglePinned,
            onSetPinColor: setSessionPinColor,
            onSessionDeleteError: (message) => {
              setSessionDeleteError(message);
              void loadSessions(false);
            },
            onSessionDeleted: (id) => {
              // 服务端已确认，立即移除并使旧请求失效。主界面会通过 refreshKey 补读一次。
              setSessionDeleteError(null);
              removeSessions([id]);
              if (onSessionDeleted) onSessionDeleted(id);
              else void loadSessions(false);
            },
          };
          const resolveSessionProject = (session: SessionInfo) => {
            const path = sidebarProjectPath(session);
            return { name: projectName(path), path };
          };
          const renderProject = (
            project: string,
            children?: ReactNode,
            drag?: {
              registerRef: (node: HTMLElement | null) => void;
              registerHitRef?: (node: HTMLElement | null) => void;
              style?: React.CSSProperties;
              onDragStart: (path: string, event: React.DragEvent<HTMLDivElement>) => void;
              onDragEnd: () => void;
            },
          ) => {
            const projectIdentity = portablePathIdentity(project);
            const collapsed = collapsedProjects.has(projectIdentity);
            const projectSessions = sessionsForProject(visibleSessions, project);
            const unpinnedProjectSessions = projectSessions.filter((session) => (
              !topPinnedIds.has(session.id) && !teamMemberSessionIds.has(session.id)
            ));
            const active = samePortablePath(project, selectedProject ?? "") || projectGroups.some((group) => samePortablePath(group.path, project) && group.worktrees.some((path) => samePortablePath(path, selectedProject ?? "")));
            const paths = [project, ...(projectGroups.find((group) => group.path === project)?.worktrees ?? [])];
            const activity = paths.reduce((total, path) => {
              const value = projectActivity.get(path);
              return { running: total.running + (value?.running ?? 0), unread: total.unread + (value?.unread ?? 0) };
            }, { running: 0, unread: 0 });
            return (
              <ProjectSection
                key={project}
                project={{
                  path: project,
                  name: projectName(project),
                  active,
                  collapsed,
                  isMobile,
                  activity: showProjectActivity(activity, t),
                  sessions: unpinnedProjectSessions,
                  sessionOrder: visibleSessionOrder,
                  layoutVersion: collapsedProjects,
                }}
                labels={{
                  empty: t("sidebar.noSessions"),
                  remove: t("sidebar.removeProjectButton", { name: projectName(project) }),
                  newSession: t("sidebar.newSessionTitle", { path: project }),
                }}
                actions={{
                  onToggleCollapsed: () => setCollapsedGroups("project", [projectIdentity], !collapsed),
                  onMove: (source, target) => handleMoveSidebarProject(source, target),
                  onRemove: () => {
                    setProjectRemovalError(null);
                    setProjectPendingRemoval(project);
                  },
                  onNewSession: () => handleNewSession(project),
                }}
                drag={drag}
                treeProps={sharedTreeProps}
              >
                {children}
              </ProjectSection>
            );
          };
          return (
            <>
              {railView === "teams" && <LazyTeamSidebarSection
                teams={teams}
                collapsedTeamIds={collapsedTeams}
                onToggleTeamCollapsed={(teamId) => setCollapsedGroups("team", [teamId], !collapsedTeams.has(teamId))}
                sessions={visibleSessions}
                selectedSessionId={selectedSessionId}
                runningSessionIds={runningSessionIds}
                awaitingInputSessionIds={awaitingInputSessionIds}
                unreadSessionIds={unreadSessionIds}
                defaultCwd={selectedCwdProp ?? selectedCwd ?? visibleProjects[0] ?? null}
                onSelectMemberSession={(sessionId, cwd) => {
                  const found = visibleSessions.find((s) => s.id === sessionId);
                  if (found) {
                    handleSelectSessionFromList(found);
                    return;
                  }
                  // 刚创建的成员会话可能尚未被列表扫描到，先查一次列表再打开。
                  void fetch(`/api/sessions?id=${encodeURIComponent(sessionId)}`, { cache: "no-store" })
                    .then((res) => (res.ok ? res.json() : null))
                    .then((data: { sessions?: SessionInfo[] } | null) => {
                      const match = data?.sessions?.find((s) => s.id === sessionId);
                      if (match) handleSelectSessionFromList(match);
                      else if (cwd) setSelectedCwd(cwd);
                    })
                    .catch(() => undefined);
                }}
                onOpenBoard={(teamId, teamName) => onOpenTeamBoard?.(teamId, teamName)}
                onSessionsDeleted={(sessionIds) => {
                  for (const id of sessionIds) onSessionDeleted?.(id);
                  if (sessionIds.length > 0) removeSessions(sessionIds);
                }}
                onTeamsChanged={(openSession) => {
                  void loadTeams();
                  void loadSessions(false);
                  if (openSession) {
                    void fetch(`/api/sessions?id=${encodeURIComponent(openSession.sessionId)}`, { cache: "no-store" })
                      .then((res) => (res.ok ? res.json() : null))
                      .then((data: { sessions?: SessionInfo[] } | null) => {
                        const match = data?.sessions?.find((s) => s.id === openSession.sessionId);
                        if (match) handleSelectSessionFromList(match);
                      })
                      .catch(() => undefined);
                  }
                }}
              />}
              {railView === "pinned" && <PinnedSessionsSection
                sessions={topPinnedSessions}
                sessionOrder={visibleTopPinnedSessionIds}
                projectOrder={topPinnedProjectOrder}
                collapsedGroups={collapsedTopPinnedProjects}
                onSetGroupCollapsed={(identity, collapsedGroupsValue) => setCollapsedGroups("top-pinned-project", [identity], collapsedGroupsValue)}
                onMoveProject={moveTopPinnedProject}
                onRemoveProject={removeTopPinnedProject}
                formatRemoveProjectLabel={(name) => t("sidebar.removePinnedProject", { name })}
                onNewSession={(path) => handleNewSession(path, { topPinOnCreate: true })}
                formatNewSessionLabel={(name) => t("sidebar.newPinnedSessionInProject", { name })}
                treeProps={{
                  ...sharedTreeProps,
                  onMoveSession: moveTopPinnedSession,
                  resolveProject: resolveSessionProject,
                }}
              />}
              {railView === "projects" && (
                <>
              <div
                ref={projectReorder.containerRef}
                onDragOver={projectReorder.handleContainerDragOver}
                onDragLeave={projectReorder.handleContainerDragLeave}
                onDrop={projectReorder.handleContainerDrop}
              >
                {projectGroups.map((group) => renderProject(group.path,
                  group.worktrees.length > 0 ? (
                    <WorktreeProjectList
                      worktrees={group.worktrees}
                      onMove={handleMoveSidebarProject}
                      renderItem={(path, drag) => renderProject(path, undefined, drag)}
                    />
                  ) : undefined,
                  {
                    registerRef: projectReorder.registerItem(group.path),
                    registerHitRef: projectReorder.registerHitArea(group.path),
                    style: projectReorder.getItemStyle(group.path),
                    onDragStart: projectReorder.startDrag,
                    onDragEnd: projectReorder.endDrag,
                  },
                ))}
              </div>
                </>
              )}
              {railView === "messages" && (
                <SidebarMessages
                  messages={sidebarMessages.messages}
                  sessionAvailable={sessionAvailableForMessages}
                  describeLive={describeLiveMessageSession}
                  onOpen={(message) => {
                    sidebarMessages.markRead([message.id]);
                    const target = visibleSessions.find((session) => session.id === message.sessionId);
                    if (target) handleSelectSessionFromList(target);
                  }}
                  onMarkAllRead={sidebarMessages.markAllRead}
                  onClearAll={sidebarMessages.clearAll}
                  onRemove={(message) => sidebarMessages.remove([message.id])}
                />
              )}
            </>
          );
        })()}
      </div>
      </div>
      </SessionSearch>
      </SidebarSelection.Provider>

      {/* File Explorer section：消息视图是全局通知，不显示文件 dock */}
      {railView !== "messages" && (selectedCwdProp || selectedCwd) && (
        <div
          ref={explorerSectionRef}
          className={`sidebar-explorer-section${explorerOpen ? " is-open" : ""}`}
        >
          <div className="sidebar-explorer-header">
            <button
              type="button"
              className="sidebar-explorer-toggle"
              onClick={() => setExplorerOpen((open) => {
                const nextOpen = !open;
                saveExplorerOpen(nextOpen);
                return nextOpen;
              })}
            >
              <svg
                width="9" height="9" viewBox="0 0 10 10" fill="none"
                stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
                style={{ transform: explorerOpen ? "rotate(90deg)" : "none", transition: "transform 0.15s", flexShrink: 0 }}
              >
                <polyline points="3 2 7 5 3 8" />
              </svg>
              {t("files.explorer")}
            </button>
            <div className="sidebar-explorer-actions">
            <ToolbarIconButton
              onClick={() => { void openInFileManager(); }}
              disabled={fileManagerUnavailable}
              title={fileManagerUnavailable
                ? t(fileManager?.reason === "remote" ? "sidebar.openInExplorerRemoteOnly" : "sidebar.openInExplorerUnsupported")
                : fileManagerLabel}
              color="var(--text-dim)"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 8a2 2 0 0 1 2-2h3.4l1.9 1.9H19a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
              </svg>
            </ToolbarIconButton>
            {onOpenTerminal && (
              <ToolbarIconButton
                onClick={() => onOpenTerminal(selectedCwd ?? selectedCwdProp!)}
                title={t("terminal.open")}
                color="var(--text-dim)"
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polyline points="4 17 10 11 4 5" /><line x1="12" y1="19" x2="20" y2="19" />
                </svg>
              </ToolbarIconButton>
            )}
            {explorerOpen && changesCount > 0 && (
              <ToolbarIconButton
                onClick={() => setChangesCollapsed((v) => !v)}
                title={t("sidebar.changedFiles", { count: changesCount })}
                ariaPressed={!changesCollapsed}
                color={changesCollapsed ? "var(--text-dim)" : "var(--accent)"}
                background={changesCollapsed ? "none" : "var(--bg-selected)"}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="3" />
                  <path d="M3 12h6" />
                  <path d="M15 12h6" />
                </svg>
              </ToolbarIconButton>
            )}
            {explorerOpen && (
              <ToolbarIconButton
                onClick={() => setFileSearchOpen((open) => !open)}
                title={t("sidebar.searchFiles")}
                ariaPressed={fileSearchOpen}
                color={fileSearchOpen ? "var(--accent)" : "var(--text-dim)"}
                background={fileSearchOpen ? "var(--bg-selected)" : "none"}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" />
                </svg>
              </ToolbarIconButton>
            )}
            {explorerOpen && (
              <ToolbarIconButton
                onClick={() => fileExplorerRef.current?.openUploadPicker("files")}
                disabled={explorerUploadBusy}
                title={t("sidebar.uploadFilesTitle")}
                color="var(--text-dim)"
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <path d="m17 8-5-5-5 5" />
                  <path d="M12 3v12" />
                </svg>
              </ToolbarIconButton>
            )}
            <ToolbarIconButton
              onClick={() => {
                if (onExplorerRefresh) onExplorerRefresh();
                else setExplorerKey((k) => k + 1);
                setExplorerRefreshDone(true);
                if (explorerRefreshTimerRef.current) clearTimeout(explorerRefreshTimerRef.current);
                explorerRefreshTimerRef.current = setTimeout(() => setExplorerRefreshDone(false), 2000);
              }}
              title={t("sidebar.refreshExplorer")}
              skipHover={explorerRefreshDone}
              color={explorerRefreshDone ? "#4ade80" : "var(--text-dim)"}
              background={explorerRefreshDone ? "rgba(74,222,128,0.18)" : "none"}
            >
              {explorerRefreshDone ? (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#4ade80" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              ) : (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                  <path d="M3 3v5h5" />
                </svg>
              )}
            </ToolbarIconButton>
            </div>
          </div>
          {fileManagerErrorMessage && (
            <div role="alert" style={{ display: "flex", alignItems: "flex-start", gap: 6, padding: "0 10px 6px", fontSize: 10, lineHeight: 1.35, color: "#f87171" }}>
              <span style={{ minWidth: 0, flex: 1, overflowWrap: "anywhere" }}>{fileManagerErrorMessage}</span>
              <DismissButton onClick={() => setFileManagerError(null)} title={t("files.dismissError")} />
            </div>
          )}
          {explorerOpen && (
            <div ref={explorerScrollRef} className="scrollbar-subtle" style={{ flex: 1, overflowY: "auto", overflowX: "hidden" }}>
              <LazyFileExplorer
                handleRef={fileExplorerRef}
                cwd={selectedCwd ?? selectedCwdProp!}
                onOpenFile={onOpenFile ?? (() => {})}
                refreshKey={explorerKey}
                onAtMention={onAtMention}
                onAtMentions={onAtMentions}
                onEntryMoved={onFileEntryMoved}
                onEntryDeleted={onFileEntryDeleted}
                onUploadBusyChange={setExplorerUploadBusy}
                changesCollapsed={changesCollapsed}
                onChangesCountChange={setChangesCount}
                fileSearchOpen={fileSearchOpen}
                onFileSearchOpenChange={setFileSearchOpen}
              />
            </div>
          )}
        </div>
      )}
      </div>
    </div>
  );
}

function showProjectActivity(
  activity: { running: number; unread: number } | undefined,
  t: (key: string) => string,
): ReactNode {
  if (!activity || (activity.running === 0 && activity.unread === 0)) return null;
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 5, flexShrink: 0, marginLeft: 6, fontSize: 10, fontFamily: "var(--font-mono)" }}>
      {activity.running > 0 && <span title={t("sidebar.agentRunning")} aria-label={`${t("sidebar.agentRunning")} (${activity.running})`} style={{ color: "var(--accent)" }}>~{activity.running}</span>}
      {activity.unread > 0 && <span title={t("sidebar.newSessionActivity")} aria-label={`${t("sidebar.newSessionActivity")} (${activity.unread})`} style={{ color: "#0891b2" }}>+{activity.unread}</span>}
    </span>
  );
}
