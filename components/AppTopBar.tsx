"use client";

import { useCallback, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { Bot, Bug, Check, GitBranch, History, Info, ListTree, MoreHorizontal, RefreshCw, ScrollText, SlidersHorizontal, Sparkles, Wrench } from "lucide-react";
import type { SessionStatsInfo } from "@/lib/pi-types";
import type { SessionTreeNode } from "@/lib/types";
import type { TopPanel } from "@/hooks/useTopPanel";
import type { ShadowSessionControl } from "@/lib/shadow-session-control";
import { hasSessionBranches } from "@/lib/session-branches";
import { LazyBranchNavigator } from "./lazy";
import { ShadowSessionToggle } from "./ShadowSessionToggle";
import { SYSTEM_PROMPT_ADDON_EDITOR_ATTR, SystemPromptAddonToggle } from "./SystemPromptAddonToggle";
import { SessionStatsButton } from "./SessionInfoControls";

// app/globals.css: 42px desktop, 44px on a phone or touch screen.
const NOOP = () => {};
/** 刷新按钮最多转这么久：读取本身没有超时，卡住的请求不该让按钮一直转下去。 */
const REFRESH_SPIN_TIMEOUT_MS = 15_000;
/** 读取常常三四十毫秒就结束，转圈一闪而过等于没有反馈：转圈至少留这么久。 */
const REFRESH_MIN_SPIN_MS = 500;
/** 完成后对勾留一会儿，够看清又不碍事。 */
const REFRESH_DONE_MS = 1_400;
type Translate = (key: string, params?: Record<string, string | number>) => string;
type AutoNameStatus = { kind: "idle" | "naming" | "success" } | { kind: "error"; message: string };

interface AppTopBarProps {
  activePanel: TopPanel | null;
  endAction: ReactNode;
  workspaceToolbarRef?: (element: HTMLDivElement | null) => void;
  locale: string;
  navigation: {
    activeLeafId: string | null;
    branchTree: SessionTreeNode[];
    isMobile: boolean;
    onLeafChange: (leafId: string | null) => void;
    onSidebarToggle: () => void;
    sidebarOpen: boolean;
    topBarRef: RefObject<HTMLDivElement | null>;
  };
  onTogglePanel: (panel: TopPanel) => void;
  /** 移动端「大纲」按钮：打开会话大纲的底部抽屉（桌面不经过这里）。 */
  outline: { available: boolean; open: boolean; onToggle: () => void };
  /** 顶栏「工具设置」：扩展工具的模型/思考强度面板。 */
  onOpenToolSettings: () => void;
  session: {
    /** Running subagents while any runs, else all of them; null without subagents. */
    agentsBadge: { count: number; running: boolean } | null;
    autoNameStatus: AutoNameStatus;
    contextUsage: { percent: number | null; contextWindow: number; tokens: number | null } | null;
    hasPersistedSession: boolean;
    identityKey: string;
    messageCount: number;
    onAutoName: () => void;
    onHistory: () => void;
    /**
     * 从服务端重读这个会话（回到前台补读的同一条路）：按钮的转圈等到它结束，
     * 只有它回答 `true`（整页真的重读过）才显示完成对勾。
     */
    onRefresh?: (() => Promise<boolean>) | null;
    onSystemPromptAddonChange?: () => void;
    shadowControl: ShadowSessionControl | null;
    show: boolean;
    stats: SessionStatsInfo | null;
    systemPrompt: string | null;
  };
  translate: Translate;
  trust: { needsTrust: boolean; onOpen: () => void };
}

// While subagents run: their count, ringed by a spinner; otherwise all of them.
function AgentsBadge({ badge, inline = false }: { badge: { count: number; running: boolean }; inline?: boolean }) {
  return (
    <span
      aria-hidden="true"
      style={{
        // 行内形态也要自己当定位容器：按钮是 `position: relative`，徽标若是 static，
        // 里面那圈运行动画的 SVG 会以整个按钮为基准，圆环跑到按钮外面去。
        position: inline ? "relative" : "absolute",
        top: inline ? undefined : 3,
        right: inline ? undefined : 3,
        marginInlineStart: inline ? 4 : undefined,
        minWidth: 13, height: 13, padding: "0 3px", display: "grid", placeItems: "center",
        borderRadius: 7,
        background: badge.running ? "color-mix(in srgb, var(--accent) 22%, var(--bg-panel))" : "var(--bg-selected)",
        color: "var(--accent)",
        fontSize: 9, lineHeight: 1, fontVariantNumeric: "tabular-nums",
        fontWeight: badge.running ? 600 : undefined,
      }}
    >
      {badge.running && (
        <svg
          className="animate-spin motion-reduce:animate-none"
          viewBox="0 0 24 24" fill="none" aria-hidden="true"
          style={{ position: "absolute", top: -3, left: -3, width: "calc(100% + 6px)", height: "calc(100% + 6px)", pointerEvents: "none" }}
        >
          <circle cx="12" cy="12" r="11" stroke="currentColor" strokeWidth="2" opacity="0.2" />
          <path d="M23 12a11 11 0 0 0-11-11" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
      )}
      {badge.count}
    </span>
  );
}

function IconButton({ active = false, children, debugButton = false, label, text = false, onClick }: { active?: boolean; children: React.ReactNode; debugButton?: boolean; label: string; text?: boolean; onClick: (event: React.MouseEvent<HTMLButtonElement>) => void }) {
  return (
    <button type="button" data-debug-button={debugButton ? "" : undefined} onClick={onClick} title={label} aria-label={label} aria-pressed={active} className={`top-bar-btn ${text ? "top-bar-text-btn" : "top-bar-icon-btn"}${active ? " is-active" : ""}`}>
      {children}
    </button>
  );
}

function AgentsButton({ activePanel, onTogglePanel, session, translate }: Pick<AppTopBarProps, "activePanel" | "onTogglePanel" | "session" | "translate">) {
  if (!session.agentsBadge) return null;
  return (
    <IconButton
      active={activePanel === "agents"}
      label={session.agentsBadge.running ? translate("agentSwitcher.titleRunning", { count: session.agentsBadge.count }) : translate("agentSwitcher.title")}
      text
      onClick={() => onTogglePanel("agents")}
    >
      <Bot size={14} aria-hidden="true" />
      <span>{translate("agentSwitcher.title")}</span>
      {session.agentsBadge.count > 0 && <AgentsBadge badge={session.agentsBadge} inline />}
    </IconButton>
  );
}

/** 顶栏「刷新」：真重开一次这个会话（整页重读 + 重连事件流），转圈直到它结束，成功后短暂显示对勾。 */
function RefreshTopBarButton({ mobile = false, onRefresh, refreshed, refreshing, translate }: { mobile?: boolean; onRefresh: () => void; refreshed: boolean; refreshing: boolean; translate: Translate }) {
  const label = translate("i18n.refresh");
  // 读的时候压暗（aria-disabled 而不是 disabled：中途被禁用会把键盘焦点丢给页面）。
  const state = refreshing ? " is-busy" : refreshed ? " has-accent" : "";
  return (
    <button
      type="button"
      onClick={onRefresh}
      title={label}
      aria-label={label}
      aria-busy={refreshing || undefined}
      aria-disabled={refreshing || undefined}
      className={`${mobile ? "mobile-top-bar-action" : "top-bar-btn top-bar-text-btn"}${state}`}
    >
      {refreshed ? (
        <Check size={mobile ? 18 : 14} aria-hidden="true" />
      ) : (
        <RefreshCw
          size={mobile ? 18 : 14}
          aria-hidden="true"
          className={refreshing ? "animate-spin motion-reduce:animate-none" : undefined}
        />
      )}
      {!mobile && label}
    </button>
  );
}

function DebugTopBarButton({ activePanel, onTogglePanel, translate }: Pick<AppTopBarProps, "activePanel" | "onTogglePanel" | "translate">) {
  return (
    <IconButton active={activePanel === "debug"} label={translate("debug.title")} text onClick={() => onTogglePanel("debug")} debugButton>
      <Bug size={14} aria-hidden="true" />
      {translate("debug.title")}
    </IconButton>
  );
}
function SessionTopBarControls({ activePanel, hideStats = false, stacked = false, locale, navigation, onOpenToolSettings, onTogglePanel, session, translate }: Pick<AppTopBarProps, "activePanel" | "navigation" | "onOpenToolSettings" | "onTogglePanel" | "session" | "translate"> & { hideStats?: boolean; stacked?: boolean; locale: string }) {
  if (!session.show) return null;
  const hasMessages = session.hasPersistedSession && (
    (session.stats?.userMessages ?? 0) > 0
    || (session.stats?.totalMessages ?? 0) > 0
    || session.messageCount > 0
  );
  const naming = session.autoNameStatus.kind === "naming";
  const autoNameDisabled = !hasMessages || naming;
  const autoNameLabel = naming
    ? translate("title.generating")
    : session.autoNameStatus.kind === "success"
      ? translate("title.updated")
      : session.autoNameStatus.kind === "error"
        ? translate("title.failed")
        : translate("title.generate");
  const shadow = session.shadowControl;
  const hasBranches = hasSessionBranches(navigation.branchTree);
  // 桌面和「更多」菜单都是图标加文字，只有图标尺寸随行高变。
  const iconSize = stacked ? 16 : 14;

  return (
    <>
      <div className={stacked ? "mobile-top-bar-menu-rows" : "top-bar-controls-row"}>
        <button type="button" onClick={session.onHistory} disabled={!session.hasPersistedSession} title={session.hasPersistedSession ? translate("history.full") : translate("history.unsaved")} aria-label={translate("history.label")} className="top-bar-btn top-bar-text-btn">
          <History size={iconSize} aria-hidden="true" />{translate("history.label")}
        </button>
        <button type="button" onClick={session.onAutoName} disabled={autoNameDisabled} title={autoNameLabel} aria-label={autoNameLabel} className="top-bar-btn top-bar-text-btn">
          <Sparkles size={iconSize} aria-hidden="true" />{autoNameLabel}
        </button>
        <AgentsButton {...{ activePanel, onTogglePanel, session, translate }} />
        {hasBranches && (stacked ? (
          <button type="button" onClick={() => onTogglePanel("branches")} aria-pressed={activePanel === "branches"}>
            <GitBranch size={16} aria-hidden="true" />{translate("i18n.branches")}
          </button>
        ) : (
          <LazyBranchNavigator
            tree={navigation.branchTree}
            activeLeafId={navigation.activeLeafId}
            onLeafChange={navigation.onLeafChange}
            inline
            compact={false}
            containerRef={navigation.topBarRef}
            open={activePanel === "branches"}
            onToggle={() => onTogglePanel("branches")}
            hasSession
          />
        ))}
        <button type="button" onClick={() => onTogglePanel("system")} title={translate("system.prompt")} aria-label={translate("system.label")} aria-pressed={activePanel === "system"} className={`top-bar-btn top-bar-text-btn${activePanel === "system" ? " is-active" : ""}${session.systemPrompt ? " has-accent" : ""}`}>
          <ScrollText size={iconSize} aria-hidden="true" />{translate("system.label")}
        </button>
        <button type="button" onClick={() => onTogglePanel("tools")} title={translate("tools.title")} aria-label={translate("tools.title")} aria-pressed={activePanel === "tools"} className={`top-bar-btn top-bar-text-btn${activePanel === "tools" ? " is-active" : ""}`}>
          <Wrench size={iconSize} aria-hidden="true" />{translate("tools.label")}
        </button>
        <button type="button" onClick={onOpenToolSettings} title={translate("tools.settingsTitle")} aria-label={translate("tools.settingsTitle")} className="top-bar-btn top-bar-text-btn">
          <SlidersHorizontal size={iconSize} aria-hidden="true" />{translate("tools.settingsLabel")}
        </button>
        <DebugTopBarButton {...{ activePanel, onTogglePanel, translate }} />
        {!stacked && <span className="top-bar-group-sep" aria-hidden="true" />}
        <ShadowSessionToggle
          enabled={shadow?.enabled ?? true}
          pending={shadow?.pending ?? false}
          available={shadow?.available ?? false}
          onToggle={shadow?.onToggle ?? NOOP}
        />
        <SystemPromptAddonToggle scopeKey={shadow?.scopeKey ?? null} sessionId={shadow?.sessionId ?? null} onChange={session.onSystemPromptAddonChange} />
      </div>
      {!hideStats && (
        <SessionStatsButton
          active={activePanel === "session"}
          contextUsage={session.contextUsage}
          isMobile={navigation.isMobile}
          locale={locale}
          onClick={() => onTogglePanel("session")}
          sessionStats={session.stats}
          translate={translate}
        />
      )}
    </>
  );
}

export function AppTopBar(props: AppTopBarProps) {
  const { activePanel, endAction, locale, navigation, onOpenToolSettings, onTogglePanel, outline, session, translate, trust, workspaceToolbarRef } = props;
  const mobileMenuId = useId();
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const [mobileToolbarMoreOpen, setMobileToolbarMoreOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshed, setRefreshed] = useState(false);
  const toolbarShellRef = useRef<HTMLDivElement>(null);
  const onRefresh = session.onRefresh ?? null;
  const refreshingRef = useRef(false);
  // 这次刷新的代号：换会话或开始下一次刷新都会推进它，过期的收尾因此改不了状态。
  const refreshTokenRef = useRef(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const minSpinTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const doneTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearRefreshTimers = useCallback(() => {
    for (const timer of [refreshTimerRef, minSpinTimerRef, doneTimerRef]) {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);
  const stopRefreshing = useCallback(() => {
    clearRefreshTimers();
    refreshingRef.current = false;
    setRefreshing(false);
    setRefreshed(false);
  }, [clearRefreshTimers]);
  // 读取跑完了：收掉转圈，用一个短暂的对勾把「刚才那一下确实发生了」说出来。
  const completeRefresh = useCallback(() => {
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = null;
    refreshingRef.current = false;
    setRefreshing(false);
    setRefreshed(true);
    if (doneTimerRef.current) clearTimeout(doneTimerRef.current);
    doneTimerRef.current = setTimeout(() => {
      doneTimerRef.current = null;
      setRefreshed(false);
    }, REFRESH_DONE_MS);
  }, []);
  const handleRefresh = useCallback(() => {
    if (!onRefresh || refreshingRef.current) return;
    const token = refreshTokenRef.current + 1;
    refreshTokenRef.current = token;
    refreshingRef.current = true;
    const startedAt = Date.now();
    if (doneTimerRef.current) clearTimeout(doneTimerRef.current);
    doneTimerRef.current = null;
    setRefreshed(false);
    setRefreshing(true);
    // 读接口没有超时：网络卡住时按钮不能一直转，转圈只为「读完了」这一个结论。
    refreshTimerRef.current = setTimeout(() => {
      if (refreshTokenRef.current !== token) return;
      stopRefreshing();
    }, REFRESH_SPIN_TIMEOUT_MS);
    void onRefresh()
      // 失败（读取 500、外部写入挡住、判定过期）与抛错都算没刷新成：只收转圈，不给对勾。
      .catch((error) => {
        console.error("[pi-web] 刷新会话失败", error);
        return false;
      })
      .then((reloaded) => {
        // 顶栏跨会话常驻：切走之后这次收尾属于上一个会话，别把新会话的转圈一起清掉。
        if (refreshTokenRef.current !== token) return;
        if (!reloaded) {
          stopRefreshing();
          return;
        }
        // 读取常常三四十毫秒就结束，转圈一闪而过没人看得见：补到最短时长再收尾。
        if (minSpinTimerRef.current) clearTimeout(minSpinTimerRef.current);
        minSpinTimerRef.current = setTimeout(() => {
          minSpinTimerRef.current = null;
          if (refreshTokenRef.current !== token) return;
          completeRefresh();
        }, Math.max(0, REFRESH_MIN_SPIN_MS - (Date.now() - startedAt)));
      });
  }, [completeRefresh, onRefresh, stopRefreshing]);
  // 换会话时作废在途那一次：它可能属于另一个会话，也可能永远不回来。
  useEffect(() => {
    refreshTokenRef.current += 1;
    stopRefreshing();
  }, [session.identityKey, stopRefreshing]);
  // 卸载时收回计时器：转圈与对勾的收尾都不该在已卸载的实例上改状态。
  useEffect(() => clearRefreshTimers, [clearRefreshTimers]);

  useEffect(() => {
    if (!mobileToolbarMoreOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      const toolbar = toolbarShellRef.current;
      const inAddonEditor = event.target instanceof Element && event.target.closest(`[${SYSTEM_PROMPT_ADDON_EDITOR_ATTR}]`);
      // 工作区通过 portal 渲染，React 点击不会沿顶栏组件冒泡，因此在原生捕获阶段互斥关闭菜单。
      const inWorkspace = event.target instanceof Element && event.target.closest(".mobile-workspace-slot");
      if (toolbar && !inAddonEditor && (inWorkspace || !event.composedPath().includes(toolbar))) setMobileToolbarMoreOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || (event.target instanceof Element && event.target.closest("dialog, [aria-modal='true']"))) return;
      event.preventDefault();
      setMobileToolbarMoreOpen(false);
      moreButtonRef.current?.focus();
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [mobileToolbarMoreOpen]);

  useEffect(() => {
    setMobileToolbarMoreOpen(false);
  }, [navigation.isMobile, session.identityKey]);

  const projectTrustWarning = session.show && trust.needsTrust ? (
    <button
      type="button"
      onClick={trust.onOpen}
      title={translate("trust.resourcesNotLoaded")}
      data-mobile-trust-banner={navigation.isMobile ? "true" : undefined}
      className={navigation.isMobile ? undefined : "top-bar-trust-pill"}
      style={navigation.isMobile ? { height: 30, width: "100%", padding: "0 10px", background: "var(--bg-panel)", border: 0, borderBottom: "1px solid var(--border)", color: "#d97706", cursor: "pointer", textAlign: "left" } : undefined}
    >
      {translate("trust.resourcesNotLoaded")}
    </button>
  ) : null;

  return (
    <div ref={toolbarShellRef} className="app-top-bar-container" style={{ position: "relative", flexShrink: 0, minWidth: 0 }}>
      <div className="app-top-bar-shell" data-mobile-toolbar={navigation.isMobile ? "true" : undefined} style={{ display: "flex", minWidth: 0, height: "var(--top-bar-height)" }}>
        <div ref={navigation.topBarRef} className="app-top-bar">
          <IconButton label={navigation.sidebarOpen ? translate("sidebar.hide") : translate("sidebar.show")} onClick={() => { setMobileToolbarMoreOpen(false); navigation.onSidebarToggle(); }}>
            {navigation.sidebarOpen ? (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="3" y="3" width="18" height="18" rx="2" /><line x1="9" y1="3" x2="9" y2="21" /></svg>
            ) : (
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M3 6h18M3 12h18M3 18h18" /></svg>
            )}
          </IconButton>
          {navigation.isMobile ? (
            session.show && (
              <div className="mobile-top-bar-primary">
                {workspaceToolbarRef && <div ref={workspaceToolbarRef} className="mobile-workspace-slot" />}
                {/* 顶栏主行只留会话标题（工作区槽位）、刷新和「更多」；统计、大纲收进「更多」菜单。 */}
                {session.hasPersistedSession && (
                  <RefreshTopBarButton mobile refreshed={refreshed} refreshing={refreshing} onRefresh={handleRefresh} translate={translate} />
                )}
                <button
                  ref={moreButtonRef}
                  type="button"
                  className="mobile-top-bar-more"
                  aria-expanded={mobileToolbarMoreOpen}
                  aria-label={translate("chat.mobileMore")}
                  aria-controls={mobileToolbarMoreOpen ? mobileMenuId : undefined}
                  onClick={() => setMobileToolbarMoreOpen((open) => !open)}
                >
                  <MoreHorizontal size={18} aria-hidden="true" />
                  <span className="mobile-top-bar-more-label">{translate("chat.mobileMore")}</span>
                </button>
              </div>
            )
          ) : (
            <>
              {(session.show || projectTrustWarning) && <span className="top-bar-group-sep" aria-hidden="true" />}
              {session.show && session.hasPersistedSession && (
                <RefreshTopBarButton refreshed={refreshed} refreshing={refreshing} onRefresh={handleRefresh} translate={translate} />
              )}
              {projectTrustWarning}
              <SessionTopBarControls {...{ activePanel, navigation, onOpenToolSettings, onTogglePanel, session, translate, locale }} />
            </>
          )}
        </div>
        <div className="app-top-bar-end" onClick={() => setMobileToolbarMoreOpen(false)}>
          {endAction}
        </div>
      </div>
      {navigation.isMobile && projectTrustWarning}
      {navigation.isMobile && activePanel === "branches" && hasSessionBranches(navigation.branchTree) && (
        <LazyBranchNavigator
          tree={navigation.branchTree}
          activeLeafId={navigation.activeLeafId}
          onLeafChange={navigation.onLeafChange}
          containerRef={navigation.topBarRef}
          inline
          hideInlineButton
          open
          hasSession
        />
      )}
      {navigation.isMobile && session.show && mobileToolbarMoreOpen && (
        <div id={mobileMenuId} className="mobile-top-bar-menu" aria-label={translate("chat.moreControls")} role="region">
          <div className="mobile-top-bar-menu-rows">
            <button
              type="button"
              data-mobile-stats-button=""
              aria-pressed={activePanel === "session"}
              onClick={() => { setMobileToolbarMoreOpen(false); onTogglePanel("session"); }}
            >
              <Info size={16} aria-hidden="true" />{translate("session.title")}
              {session.contextUsage?.percent != null && (
                <span aria-hidden="true" style={{ marginInlineStart: "auto", color: "var(--text-dim)", fontSize: 12, fontVariantNumeric: "tabular-nums" }}>{Math.round(session.contextUsage.percent)}%</span>
              )}
            </button>
            {outline.available && (
              <button
                type="button"
                data-mobile-outline-button=""
                aria-pressed={outline.open}
                onClick={() => { setMobileToolbarMoreOpen(false); outline.onToggle(); }}
              >
                <ListTree size={16} aria-hidden="true" />{translate("chatMinimap.mobileOpen")}
              </button>
            )}
          </div>
          <SessionTopBarControls
            {...{ activePanel, navigation, translate, locale }}
            onOpenToolSettings={() => { setMobileToolbarMoreOpen(false); onOpenToolSettings(); }}
            stacked
            hideStats
            onTogglePanel={(panel) => { setMobileToolbarMoreOpen(false); onTogglePanel(panel); }}
            session={{
              ...session,
              onHistory: () => { setMobileToolbarMoreOpen(false); session.onHistory(); },
            }}
          />
        </div>
      )}
    </div>
  );
}
