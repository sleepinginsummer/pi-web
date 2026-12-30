"use client";

import { ArrowUpToLine, Copy, MoreHorizontal, Pin as PinIcon, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import { useI18n } from "@/hooks/useI18n";
import { formatRelativeTime, formatShortRelativeTime } from "@/lib/i18n/format";
import { sessionRowMinHeight } from "@/lib/session-row-metrics";
import { useSessionItemMutations, type SessionDeleteMode, type SessionDeleteStep } from "@/hooks/useSessionItemMutations";
import { useSwipeActions } from "@/hooks/useSwipeActions";
import { dispatchSessionRowContextMenu } from "@/lib/session-row-context-menu";
import { copyText } from "@/lib/clipboard";
import { isPlainActivation, sessionDeepLink } from "@/lib/session-links";
import { prefetchSessionView } from "@/lib/session-view-prefetch";
import { DEFAULT_SESSION_PIN_COLOR, SESSION_PIN_COLOR_IDS, SESSION_PIN_COLORS, type SessionPinColor } from "@/lib/sidebar-preference-state";
import { parseSkillMessage } from "@/lib/skill-block";
import type { SessionInfo } from "@/lib/types";
import { lookupModelDisplayName, ModelBrandIcon, useResolvedModelBrandIcon } from "./ModelBrandIcon";
import { useSidebarSelection } from './SidebarSelection';
import { SidebarMenu, type SidebarMenuAnchor, type SidebarMenuItem } from "./SidebarMenu";

// 滑开的操作按钮带文字（置顶 / 标记 / 改名 / 删除），比纯图标宽一些。
const SESSION_SWIPE_ACTION_BUTTON_WIDTH = 56;
// 悬停时为置顶（或标记）、删除和更多三个按钮留出宽度。
const DESKTOP_ACTION_BUTTON_WIDTH = 24;
const DESKTOP_ACTION_GAP = 2;
const DESKTOP_ACTION_COUNT = 3;
const DESKTOP_SESSION_ACTIONS_WIDTH = DESKTOP_ACTION_BUTTON_WIDTH * DESKTOP_ACTION_COUNT + DESKTOP_ACTION_GAP * (DESKTOP_ACTION_COUNT - 1);

type ActionTone = "pin" | "topPin" | "accent" | "danger";

interface SessionItemStatus {
  isSelected: boolean;
  isRunning?: boolean;
  /** 运行停在扩展对话框上，需要用户作答；仍属于运行中。 */
  isAwaitingInput?: boolean;
  /** 这个会话启动的、仍在运行的后台命令数；不算 agent 运行中。 */
  backgroundCommands?: number;
  /** 最近一次待触发定时任务的时间（毫秒），没有则为 null。 */
  nextScheduledTaskAt?: number | null;
  /** 首条消息还在等待初始化：这一行显示“创建会话中”。 */
  startingFirstMessage?: string;
  isUnread?: boolean;
  isPinned?: boolean;
  pinColor?: SessionPinColor;
  /** 是否处于顶部独立置顶区（与 isPinned 彩色标记相互独立）。 */
  isTopPinned?: boolean;
}

interface SessionItemMobileState {
  enabled: boolean;
  swipeOpen: boolean;
  onSwipeOpenChange: (open: boolean) => void;
}

interface SessionItemActions {
  onClick: () => void;
  onRenamed?: () => void;
  onDeleted?: (id: string) => void;
  onDeleteError?: (message: string) => void;
  onTogglePinned?: () => void;
  onToggleTopPinned?: () => void;
  onSetPinColor?: (color: SessionPinColor) => void;
}

interface SessionItemTreeState {
  depth?: number;
  hasChildren?: boolean;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  /** 直接子代理数量；大于 0 时在模型图标下方显示机器人图标和数量，点它展开/折叠。 */
  subagentCount?: number;
}

interface SessionItemProps {
  session: SessionInfo;
  status: SessionItemStatus;
  mobile: SessionItemMobileState;
  actions: SessionItemActions;
  tree?: SessionItemTreeState;
  /** 顶部置顶区展示用：在元数据行标明所属项目目录名。 */
  project?: { name: string; path: string };
}


function RenameIcon({ size }: { size: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" /></svg>;
}

function DeleteIcon({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="3 6 5 6 21 6" /><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" /><path d="M10 11v6M14 11v6" /><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
    </svg>
  );
}

function SessionActionButton({ mobile, open, label, title, shortLabel, pressed, tone, onClick, children, buttonRef, expanded }: {
  mobile: boolean;
  open: boolean;
  label: string;
  title?: string;
  /** 滑开按钮图标下的短文字（移动端）。 */
  shortLabel?: string;
  pressed?: boolean;
  tone: ActionTone;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  children: ReactNode;
  buttonRef?: RefObject<HTMLButtonElement | null>;
  expanded?: boolean;
}) {
  const color = tone === "danger"
    ? "#ef4444"
    : tone === "accent"
      ? "var(--accent)"
      : tone === "topPin"
        ? (pressed ? "var(--accent)" : "var(--text-muted)")
        : pressed ? "#d97706" : "var(--text-muted)";
  const background = !mobile
    ? "transparent"
    : tone === "danger"
      ? "color-mix(in srgb, #ef4444 12%, var(--bg-panel))"
      : tone === "topPin" || tone === "accent"
        ? "color-mix(in srgb, var(--accent) 12%, var(--bg-panel))"
        : pressed ? "color-mix(in srgb, #f59e0b 14%, var(--bg-panel))" : "var(--bg-hover)";
  return (
    <button
      ref={buttonRef}
      type="button"
      className={mobile ? undefined : "session-row-action"}
      tabIndex={mobile && !open ? -1 : 0}
      title={title ?? label}
      aria-label={label}
      aria-pressed={tone === "pin" || tone === "topPin" ? pressed : undefined}
      aria-expanded={expanded}
      aria-haspopup={expanded === undefined ? undefined : "menu"}
      onClick={onClick}
      style={{ width: mobile ? SESSION_SWIPE_ACTION_BUTTON_WIDTH : DESKTOP_ACTION_BUTTON_WIDTH, height: mobile ? "100%" : 24, display: "flex", flexDirection: mobile ? "column" : "row", gap: 2, alignItems: "center", justifyContent: "center", padding: 0, flexShrink: 0, border: "none", borderRadius: mobile ? 0 : 5, boxShadow: mobile ? "inset 1px 0 var(--border)" : undefined, pointerEvents: "auto", background, color, cursor: "pointer", touchAction: "manipulation", fontSize: 10.5, lineHeight: 1.1, transition: "background 0.12s, color 0.12s" }}
    >
      {children}
      {mobile && shortLabel && <span aria-hidden="true" style={{ whiteSpace: "nowrap" }}>{shortLabel}</span>}
    </button>
  );
}

/** 移动端左滑露出的操作：没滑开时不画（visibility），否则会透在半透明的选中底色下面。 */
function SessionSwipeActions({ open, revealed, isPinned, isTopPinned, onToggleTopPinned, onTogglePinned, onRename, onDelete }: {
  open: boolean;
  /** 正在滑或已经滑开。 */
  revealed: boolean;
  isPinned: boolean;
  isTopPinned: boolean;
  onToggleTopPinned?: (event: MouseEvent<HTMLButtonElement>) => void;
  onTogglePinned: (event: MouseEvent<HTMLButtonElement>) => void;
  onRename: (event: MouseEvent<HTMLButtonElement>) => void;
  onDelete: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const { t } = useI18n();
  const swipeWidth = SESSION_SWIPE_ACTION_BUTTON_WIDTH * (onToggleTopPinned ? 4 : 3);
  return (
    <div data-session-swipe-actions aria-hidden={!open} style={{ position: "absolute", inset: "0 0 0 auto", width: swipeWidth, height: "100%", display: "flex", zIndex: 0, visibility: revealed ? "visible" : "hidden" }}>
      {onToggleTopPinned && (
        <SessionActionButton mobile open={open} label={t(isTopPinned ? "sidebar.unpinTop" : "sidebar.pinTop")} shortLabel={t(isTopPinned ? "sidebar.swipeUntop" : "sidebar.swipeTop")} pressed={isTopPinned} tone="topPin" onClick={onToggleTopPinned}>
          <ArrowUpToLine size={17} strokeWidth={2} aria-hidden="true" />
        </SessionActionButton>
      )}
      <SessionActionButton mobile open={open} label={t(isPinned ? "sidebar.unpin" : "sidebar.pin")} shortLabel={t(isPinned ? "sidebar.swipeUnpin" : "sidebar.swipePin")} pressed={isPinned} tone="pin" onClick={onTogglePinned}>
        <PinIcon size={17} strokeWidth={2} aria-hidden="true" style={{ transform: "rotate(45deg)" }} />
      </SessionActionButton>
      <SessionActionButton mobile open={open} label={t("sidebar.rename")} shortLabel={t("sidebar.swipeRename")} tone="accent" onClick={onRename}><RenameIcon size={17} /></SessionActionButton>
      <SessionActionButton mobile open={open} label={t("sidebar.delete")} shortLabel={t("sidebar.delete")} tone="danger" onClick={onDelete}><DeleteIcon size={17} /></SessionActionButton>
    </div>
  );
}

/**
 * 桌面悬停直接显示删除按钮，右键菜单保留删除快捷操作。
 * 菜单经 `SidebarMenu` 挂到 body，不受虚拟行的 overflow 裁切。
 * ⋯ 菜单贴着按钮，右键菜单在指针处打开。
 */
function DesktopSessionActions({ sessionId, isPinned, isTopPinned, menuAnchor, onMenuAnchorChange, onToggleTopPinned, onTogglePinned, onRename, onDelete }: {
  sessionId: string;
  isPinned: boolean;
  isTopPinned: boolean;
  /** 菜单打开时的锚点；null 表示关着。 */
  menuAnchor: SidebarMenuAnchor | null;
  onMenuAnchorChange: (anchor: SidebarMenuAnchor | null) => void;
  onToggleTopPinned?: (event: MouseEvent<HTMLButtonElement>) => void;
  onTogglePinned: (event: MouseEvent<HTMLButtonElement>) => void;
  onRename: (event: MouseEvent<HTMLButtonElement>) => void;
  onDelete: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const { t } = useI18n();
  const moreRef = useRef<HTMLButtonElement>(null);
  const menuOpen = menuAnchor !== null;
  // 菜单项回调拿不到按钮事件：造一个只带 stopPropagation / shiftKey 的事件交给原处理器。
  const synthetic = (shiftKey = false) => ({ stopPropagation() {}, preventDefault() {}, shiftKey }) as unknown as MouseEvent<HTMLButtonElement>;
  const items: SidebarMenuItem[] = [
    ...(onToggleTopPinned ? [{
      type: "item" as const,
      id: "pin",
      label: t(isPinned ? "sidebar.unpin" : "sidebar.pin"),
      icon: <PinIcon size={14} strokeWidth={2} aria-hidden="true" style={{ transform: "rotate(45deg)" }} />,
      onSelect: () => onTogglePinned(synthetic()),
    }] : []),
    { type: "item", id: "rename", label: t("sidebar.rename"), icon: <RenameIcon size={14} />, onSelect: () => onRename(synthetic()) },
    {
      type: "item", id: "copy-id", label: t("session.copyId"), icon: <Copy size={14} />,
      onSelect: () => void copyText(sessionId).catch((error) => {
        console.warn("复制会话 ID 失败", error);
        window.prompt(t("session.copyId"), sessionId);
      }),
    },
  ];
  if (menuAnchor?.kind === "point") {
    items.push(
      { type: "separator", id: "sep" },
      { type: "item", id: "delete", label: t("sidebar.delete"), title: t("sidebar.deleteWithShiftClick"), danger: true, icon: <DeleteIcon size={14} />, onSelect: (event) => onDelete(synthetic(event.shiftKey)) },
    );
  }
  return (
    <div style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", gap: DESKTOP_ACTION_GAP, flexShrink: 0, height: "100%" }}>
      {onToggleTopPinned ? (
        <SessionActionButton mobile={false} open label={t(isTopPinned ? "sidebar.unpinTop" : "sidebar.pinTop")} pressed={isTopPinned} tone="topPin" onClick={onToggleTopPinned}>
          <ArrowUpToLine size={14} strokeWidth={2} aria-hidden="true" />
        </SessionActionButton>
      ) : (
        <SessionActionButton mobile={false} open label={t(isPinned ? "sidebar.unpin" : "sidebar.pin")} pressed={isPinned} tone="pin" onClick={onTogglePinned}>
          <PinIcon size={14} strokeWidth={2} aria-hidden="true" style={{ transform: "rotate(45deg)" }} />
        </SessionActionButton>
      )}
      <SessionActionButton mobile={false} open label={t("sidebar.delete")} title={t("sidebar.deleteWithShiftClick")} tone="danger" onClick={onDelete}>
        <DeleteIcon size={14} />
      </SessionActionButton>
      <SessionActionButton
        mobile={false}
        open
        buttonRef={moreRef}
        expanded={menuOpen}
        label={t("sidebar.moreActions")}
        tone="pin"
        onClick={(event) => {
          event.stopPropagation();
          const rect = moreRef.current?.getBoundingClientRect();
          onMenuAnchorChange(menuOpen || !rect ? null : { kind: "rect", rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }, align: "end" });
        }}
      >
        <MoreHorizontal size={15} strokeWidth={2} aria-hidden="true" />
      </SessionActionButton>
      <SidebarMenu
        open={menuOpen}
        anchor={menuAnchor}
        sheet={false}
        ariaLabel={t("sidebar.sessionActions")}
        items={items}
        cancelLabel={t("sidebar.cancel")}
        returnFocusTo={moreRef.current}
        width={220}
        onClose={() => onMenuAnchorChange(null)}
      />
    </div>
  );
}

export function RunningSessionIndicator() {
  const { t } = useI18n();
  return (
    <span role="img" title={t("sidebar.agentRunning")} aria-label={t("sidebar.agentRunning")} className="session-running-indicator">
      {/* SVG 只绘制形状，旋转交给外层 HTML 的 CSS 动画，避免 SMIL 逐帧布局。 */}
      <span className="session-running-spinner" aria-hidden="true">
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
          <circle cx="6" cy="6" r="5.25" stroke="currentColor" strokeWidth="1.5" opacity="0.28" />
          <path d="M 2.288 2.288 A 5.25 5.25 0 0 1 9.712 2.288" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </span>
    </span>
  );
}

/** 与运行中指示器同位置同尺寸，用不同的颜色与动效区分：琥珀色呼吸圆点表示“需要你”。 */
export function AwaitingInputSessionIndicator() {
  const { t } = useI18n();
  return (
    <span title={t("sidebar.awaitingInput")} aria-label={t("sidebar.awaitingInput")} style={{ width: 14, height: 14, display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0, color: "#d97706" }}>
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
        <circle cx="7" cy="7" r="3" fill="currentColor">
          <animate attributeName="opacity" values="1;0.35;1" dur="1.6s" repeatCount="indefinite" />
        </circle>
        <circle cx="7" cy="7" r="5" stroke="currentColor" strokeWidth="1.2" opacity="0.3" />
      </svg>
    </span>
  );
}

/**
 * 后台命令运行中：与 agent 运行中区分——灰色、虚线、慢速旋转。
 * agent 自己在跑时不单独显示，只在运行图标角上加一个灰点（BackgroundCommandBadge）。
 */
function BackgroundCommandSessionIndicator({ count }: { count: number }) {
  const { t } = useI18n();
  const label = t("sidebar.backgroundCommandsRunning", { count });
  return (
    <span data-session-indicator="background-command" title={label} aria-label={label} style={{ width: 14, height: 14, display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0, color: "var(--text-muted)" }}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true"><g><circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeDasharray="3.5 4.4" /><animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="2.6s" repeatCount="indefinite" /></g></svg>
    </span>
  );
}

function BackgroundCommandBadge({ count, children }: { count: number; children: ReactNode }) {
  const { t } = useI18n();
  if (count <= 0) return <>{children}</>;
  return (
    <span title={t("sidebar.backgroundCommandsRunning", { count })} style={{ position: "relative", display: "inline-flex", flexShrink: 0 }}>
      {children}
      <span data-session-indicator="background-command-badge" aria-hidden="true" style={{ position: "absolute", right: -2, bottom: -1, width: 5, height: 5, borderRadius: "50%", background: "var(--text-muted)", boxShadow: "0 0 0 1.5px var(--bg-panel)" }} />
    </span>
  );
}

/** 有待触发的定时任务：静态时钟，不加动画——此刻没有东西在跑。 */
function ScheduledTaskSessionIndicator({ at }: { at: number }) {
  const { t } = useI18n();
  const label = t("sidebar.nextScheduledTask", { time: formatScheduledTime(at) });
  return (
    <span data-session-indicator="scheduled-task" title={label} aria-label={label} style={{ width: 14, height: 14, display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0, color: "var(--text-dim)" }}>
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>
    </span>
  );
}

function formatScheduledTime(at: number): string {
  const date = new Date(at);
  const now = new Date();
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return date.toDateString() === now.toDateString() ? time : `${date.toLocaleDateString([], { month: "numeric", day: "numeric" })} ${time}`;
}

/**
 * 行首状态：同一位置只显示一个状态，优先级：等待输入 > agent 运行中 > 后台命令 > 未读 > 待触发定时任务。
 * agent 运行或等待输入时若还有后台命令，在图标角上加灰点。定时任务排在未读之后：它只是在等。
 * 状态统一排在会话行最前面（模型图标之前），时间仍在行尾。
 */
function SessionRunIndicator({ isRunning, isAwaitingInput, backgroundCommands }: {
  isRunning?: boolean;
  isAwaitingInput?: boolean;
  backgroundCommands: number;
}) {
  if (isRunning && isAwaitingInput) return <BackgroundCommandBadge count={backgroundCommands}><AwaitingInputSessionIndicator /></BackgroundCommandBadge>;
  if (isRunning) return <BackgroundCommandBadge count={backgroundCommands}><RunningSessionIndicator /></BackgroundCommandBadge>;
  return null;
}

/** 运行状态之外的状态图标：运行中由 SessionRunIndicator 占位，这里不重复渲染。 */
function SessionStatusIndicator({ backgroundCommands, nextScheduledTaskAt, isUnread }: {
  backgroundCommands: number;
  nextScheduledTaskAt: number | null;
  isUnread?: boolean;
}) {
  if (backgroundCommands > 0) return <BackgroundCommandSessionIndicator count={backgroundCommands} />;
  if (isUnread) return <UnreadSessionIndicator />;
  if (nextScheduledTaskAt !== null) return <ScheduledTaskSessionIndicator at={nextScheduledTaskAt} />;
  return null;
}

export function UnreadSessionIndicator() {
  const { t } = useI18n();
  return (
    <span title={t("sidebar.newActivity")} aria-label={t("sidebar.newSessionActivity")} style={{ width: 14, height: 14, display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0, color: "#0891b2" }}>
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><circle cx="7" cy="7" r="2.5" fill="currentColor" /><circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.2" opacity="0.28" /></svg>
    </span>
  );
}

const NEUTRAL_CONFIRM_BUTTON = { height: 30, padding: "0 9px", background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text)", fontSize: 12, fontWeight: 600 } as const;
const DANGER_CONFIRM_BUTTON = { height: 30, padding: "0 9px", background: "#ef4444", border: "none", borderRadius: 6, color: "#fff", fontSize: 12, fontWeight: 600 } as const;
const MUTED_CONFIRM_BUTTON = { ...NEUTRAL_CONFIRM_BUTTON, color: "var(--text-muted)", fontWeight: 500 } as const;

function ConfirmButton({ style, title, label, onClick }: { style: CSSProperties; title?: string; label: string; onClick: () => void }) {
  return <button type="button" title={title} onClick={(event) => { event.stopPropagation(); onClick(); }} style={style}>{label}</button>;
}

function SessionDeleteConfirm({ title, step, pending, onChoose, onConfirm, onBack, onCancel }: {
  title: string;
  step: SessionDeleteStep;
  pending: boolean;
  onChoose: (mode: SessionDeleteMode) => void;
  onConfirm: (mode: SessionDeleteMode) => void;
  onBack: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const shortTitle = title.slice(0, 22) + (title.length > 22 ? "…" : "");
  if (pending) {
    return (
      <span role="status" style={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {t(step === "archive" ? "sidebar.archivingSession" : "sidebar.deletingSessions")} {shortTitle}
      </span>
    );
  }
  const prompt = step === "choose"
    ? t("sidebar.deleteSession", { title: shortTitle })
    : step === "archive" ? t("sidebar.confirmArchivePrompt") : t("sidebar.confirmDeletePrompt");
  return (
    <>
      <div title={prompt} style={{ flex: 1, minWidth: 0, fontSize: 12, color: step === "permanent" ? "#ef4444" : "var(--text)", fontWeight: step === "choose" ? 400 : 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{prompt}</div>
      <div style={{ display: "flex", gap: 5, flexShrink: 0 }}>
        {step === "choose" ? (
          <>
            <ConfirmButton style={NEUTRAL_CONFIRM_BUTTON} title={t("sidebar.archiveHint")} label={t("sidebar.archive")} onClick={() => onChoose("archive")} />
            <ConfirmButton style={DANGER_CONFIRM_BUTTON} title={t("sidebar.deletePermanentlyHint")} label={t("sidebar.delete")} onClick={() => onChoose("permanent")} />
            <ConfirmButton style={MUTED_CONFIRM_BUTTON} label={t("sidebar.cancel")} onClick={onCancel} />
          </>
        ) : (
          <>
            <ConfirmButton style={step === "permanent" ? DANGER_CONFIRM_BUTTON : NEUTRAL_CONFIRM_BUTTON} title={step === "permanent" ? t("sidebar.deletePermanentlyHint") : t("sidebar.archiveHint")} label={step === "permanent" ? t("sidebar.confirmDelete") : t("sidebar.confirmArchive")} onClick={() => onConfirm(step)} />
            <ConfirmButton style={MUTED_CONFIRM_BUTTON} label={t("sidebar.back")} onClick={onBack} />
          </>
        )}
      </div>
    </>
  );
}

function SessionPinColorPicker({ selected, mobile, opener, onSelect, onUnpin, onClose }: {
  mobile: boolean;
  opener: HTMLButtonElement;
  selected: SessionPinColor;
  onSelect: (color: SessionPinColor) => void;
  onUnpin: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const size = mobile ? 30 : 16;
  const circleStyle: CSSProperties = { width: size, height: size, borderRadius: "50%" };
  const buttonStyle: CSSProperties = {
    flex: "1 1 0", minWidth: 0, maxWidth: mobile ? undefined : 28, height: mobile ? 56 : 32,
    display: "flex", alignItems: "center", justifyContent: "center", padding: 0,
    background: "none", border: "none", cursor: "pointer", color: "var(--text-muted)",
  };
  const palette = (
    <div
      role="group"
      aria-label={t("sidebar.pinColor")}
      data-session-pin-colors
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => { if (event.key === "Escape") onClose(); }}
      style={mobile
        ? { display: "grid", gridTemplateColumns: "repeat(3, 1fr)", maxWidth: 400, margin: "0 auto", padding: "4px 12px" }
        : { flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 2 }}
    >
      {SESSION_PIN_COLOR_IDS.map((color) => (
        <button
          key={color}
          type="button"
          autoFocus={!mobile && color === selected}
          data-sidebar-menu-autofocus={mobile && color === selected ? "" : undefined}
          title={t(`sidebar.pinColor.${color}`)}
          aria-label={t(`sidebar.pinColor.${color}`)}
          aria-pressed={color === selected}
          data-session-pin-color={color}
          onClick={() => onSelect(color)}
          style={buttonStyle}
        >
          <span aria-hidden="true" style={{ ...circleStyle, background: SESSION_PIN_COLORS[color].background, boxShadow: color === selected ? "0 0 0 2px var(--bg), 0 0 0 3.5px var(--text-muted)" : "none" }} />
        </button>
      ))}
      <button type="button" title={t("sidebar.unpin")} aria-label={t("sidebar.unpin")} onClick={onUnpin} style={buttonStyle}>
        <span aria-hidden="true" style={{ ...circleStyle, display: "grid", placeItems: "center", background: "var(--text-muted)", color: "var(--bg)" }}>
          <X size={mobile ? 20 : 12} strokeWidth={3} />
        </span>
      </button>
    </div>
  );
  if (!mobile) return palette;
  return (
    <SidebarMenu
      open sheet anchor={null} returnFocusTo={opener}
      title={t("sidebar.pinColor")} ariaLabel={t("sidebar.pinColor")}
      cancelLabel={t("sidebar.cancel")} onClose={onClose}
    >
      {palette}
    </SidebarMenu>
  );
}

function SessionRenameInput({ inputRef, value, onChange, onCommit, onCancel }: {
  inputRef: RefObject<HTMLInputElement | null>;
  value: string;
  onChange: (value: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}) {
  return (
    <input
      ref={inputRef}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      onBlur={onCommit}
      onKeyDown={(event) => {
        if (event.key === "Enter") onCommit();
        if (event.key === "Escape") onCancel();
      }}
      autoFocus
      style={{ flex: 1, height: 30, padding: "5px 8px", border: "1px solid var(--accent)", borderRadius: 5, outline: "none", background: "var(--bg)", color: "var(--text)", fontSize: 12 }}
    />
  );
}

/** 子代理行首与数量按钮共用的机器人图标。 */
function SubagentGlyph({ size }: { size: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }} aria-hidden="true"><rect x="5" y="7" width="14" height="11" rx="2" /><path d="M9 11h.01M15 11h.01M9 15h6M12 7V4M10 4h4" /></svg>;
}

/**
 * 子代理展开入口：无边框的「机器人图标 + 数量」，放在模型图标正下方。
 * 图标固定在中间列，数量单独占右列，数字变化不会把图标推离模型图标的中轴。
 */
function SubagentToggle({ count, expanded, mobile, onToggle }: {
  count: number;
  expanded: boolean;
  mobile: boolean;
  onToggle?: () => void;
}) {
  const { t } = useI18n();
  const label = `${t(expanded ? "sidebar.collapseSubagents" : "sidebar.expandSubagents")} · ${t("sidebar.subagentCount", { count })}`;
  return (
    <button
      type="button"
      className="session-subagent-toggle"
      data-session-subagent-toggle
      aria-expanded={expanded}
      title={label}
      aria-label={label}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => { event.stopPropagation(); onToggle?.(); }}
      style={{
        display: "grid", gridTemplateColumns: "minmax(0, 1fr) 14px minmax(0, 1fr)", gridTemplateRows: "1fr", alignItems: "center", justifyItems: "start",
        width: "100%", height: mobile ? 26 : 20, flexShrink: 0, padding: 0, border: "none", borderRadius: 4, background: "transparent",
        color: expanded ? "var(--accent)" : "var(--text-dim)", fontSize: mobile ? 12 : 11, fontWeight: 600, lineHeight: "14px",
        fontVariantNumeric: "tabular-nums", cursor: "pointer", touchAction: "manipulation",
      }}
    >
      <span style={{ gridColumn: 2, display: "inline-flex", alignItems: "center", justifyContent: "center" }}><SubagentGlyph size={14} /></span>
      <span data-session-subagent-count style={{ gridColumn: 3, whiteSpace: "nowrap" }}>{count}</span>
    </button>
  );
}

function SessionRowContent({ session, view, actions }: {
  session: SessionInfo;
  view: {
    title: string;
    status: Required<Pick<SessionItemStatus, "isSelected" | "isPinned" | "isTopPinned">> & Pick<SessionItemStatus, "isRunning" | "isAwaitingInput" | "backgroundCommands" | "nextScheduledTaskAt" | "isUnread" | "startingFirstMessage" | "pinColor">;
    isMobile: boolean;
    selecting: boolean;
    hovered: boolean;
    menuAnchor: SidebarMenuAnchor | null;
    tree: Required<Pick<SessionItemTreeState, "depth" | "hasChildren" | "collapsed">> & Pick<SessionItemTreeState, "subagentCount">;
    project?: { name: string; path: string };
  };
  actions: {
    onToggleCollapse?: () => void;
    onMenuAnchorChange: (anchor: SidebarMenuAnchor | null) => void;
    onToggleTopPinned?: (event: MouseEvent<HTMLButtonElement>) => void;
    onTogglePinned: (event: MouseEvent<HTMLButtonElement>) => void;
    onPickPinColor: (button: HTMLButtonElement) => void;
    onRename: (event: MouseEvent<HTMLButtonElement>) => void;
    onDelete: (event: MouseEvent<HTMLButtonElement>) => void;
  };
}) {
  const { status, isMobile, hovered, menuAnchor, tree, project } = view;
  const menuOpen = menuAnchor !== null;
  const { isSelected, isUnread, isPinned, isTopPinned, startingFirstMessage } = status;
  const { depth, collapsed, subagentCount = 0 } = tree;
  const { onToggleCollapse, onMenuAnchorChange, onToggleTopPinned, onTogglePinned, onPickPinColor, onRename, onDelete } = actions;
  const pinColorStyle = SESSION_PIN_COLORS[status.pinColor ?? DEFAULT_SESSION_PIN_COLOR];
  const { locale, t } = useI18n();
  const title = startingFirstMessage === undefined
    ? view.title
    : `${t("sidebar.creatingSession")} · ${startingFirstMessage.slice(0, 50)}`;
  const modelBrandIcon = useResolvedModelBrandIcon(session.model);
  const modelTooltip = session.model
    ? (() => {
        const displayName = lookupModelDisplayName(session.model.provider, session.model.modelId);
        const label = displayName ?? `${session.model.provider} / ${session.model.modelId}`;
        return modelBrandIcon?.vendor ? `${modelBrandIcon.vendor} · ${label}` : label;
      })()
    : undefined;
  // 标题保持原字号：短标题一行，放不下时最多换成两行；时间和图钉仍单独保留宽度。
  const branchLine = session.currentBranch ? `\n${session.isWorktree ? "Worktree" : "当前分支"}: ${session.currentBranch}` : "";
  const rowTooltip = `${title}\n${formatRelativeTime(session.modified, locale)} · ${t("sidebar.messagesCount", { count: session.messageCount })}${project ? ` · ${project.path}` : ""}${branchLine}`;
  const showActions = !isMobile && (hovered || menuOpen) && !view.selecting;
  // 手机把图钉放在时间上方，标记前后共用同一列，长标题不随 Pin 状态跳动。
  const timeLayout: CSSProperties = isMobile
    ? { width: 44, marginLeft: 4, padding: 0, textAlign: "center" }
    : { marginLeft: 8, padding: "0 5px", textAlign: "right" };
  return (
    <>
      {depth > 0 && (
        <span style={{ display: "inline-flex", flexShrink: 0, color: "var(--accent)" }}><SubagentGlyph size={11} /></span>
      )}
      <div title={rowTooltip} style={{ position: "relative", flex: 1, minWidth: 0, alignSelf: "stretch", display: "flex", alignItems: "center", gap: 8, boxSizing: "border-box" }}>
        <span data-session-leading style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", alignSelf: "stretch", flexShrink: 0, width: isMobile ? 44 : 28, gap: 1 }}>
          {modelBrandIcon && <ModelBrandIcon resolved={modelBrandIcon} size={14} title={modelTooltip} />}
          {subagentCount > 0 && <SubagentToggle count={subagentCount} expanded={!collapsed} mobile={isMobile} onToggle={onToggleCollapse} />}
        </span>
        <div data-session-title-flow style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", color: isSelected ? "var(--session-selected-text)" : "var(--text)", fontSize: isMobile ? 14 : 13, fontWeight: isSelected ? 600 : isUnread || isPinned ? 500 : 400, lineHeight: "18px" }}>
          <div data-session-title-content style={{ position: "relative", flex: 1, minWidth: 0, display: "flex", alignItems: "center", padding: "6px 0", boxSizing: "border-box" }}>
            <span data-session-title style={{ flex: 1, minWidth: 0, display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: 2, overflow: "hidden", whiteSpace: "normal", overflowWrap: "anywhere" }}>{title}</span>
            <span data-session-meta style={{ flexShrink: 1, marginLeft: 6, maxWidth: "35%", overflow: "hidden", color: "var(--text-dim)", fontSize: 10, whiteSpace: "nowrap", visibility: showActions ? "hidden" : "visible" }}>
              {session.isWorktree && session.currentBranch && (
                <span style={{ display: "flex", alignItems: "center", gap: 3, color: "var(--accent)", minWidth: 0, overflow: "hidden" }}>
                  <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }} aria-hidden="true"><line x1="6" y1="3" x2="6" y2="15" /><circle cx="18" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><path d="M18 9a9 9 0 0 1-9 9" /></svg>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{session.currentBranch}</span>
                </span>
              )}
              {project && (
                <span data-session-project title={project.path} style={{ color: "var(--text-muted)", fontWeight: 500, minWidth: "2.5ch", overflow: "hidden", textOverflow: "ellipsis" }}>{project.name}</span>
              )}
            </span>
            {!isMobile && !view.selecting && (
              <div
                data-session-actions
                style={{
                  position: "absolute",
                  top: "50%",
                  right: 0,
                  transform: "translateY(-50%)",
                  flexShrink: 0,
                  display: showActions ? "flex" : "none",
                  width: DESKTOP_SESSION_ACTIONS_WIDTH,
                  height: 24,
                  background: "var(--bg-panel)",
                  borderRadius: 5,
                  visibility: showActions ? "visible" : "hidden",
                  // 操作层悬浮在标题/元数据尾部，不参与排版，悬停不会让标题重新换行或把行撑高。
                  pointerEvents: "none",
                  zIndex: 2,
                }}
              >
                {showActions && (
                  <DesktopSessionActions
                    sessionId={session.id}
                    isPinned={isPinned}
                    isTopPinned={isTopPinned}
                    menuAnchor={menuAnchor}
                    onMenuAnchorChange={onMenuAnchorChange}
                    onToggleTopPinned={onToggleTopPinned}
                    onTogglePinned={onTogglePinned}
                    onRename={onRename}
                    onDelete={onDelete}
                  />
                )}
              </div>
            )}
          </div>
          {isPinned && !view.selecting ? (
            <button
              type="button"
              data-session-pin-marker data-session-time
              title={t("sidebar.pinColor")}
              aria-label={t("sidebar.pinColor")}
              onPointerDown={(event) => event.stopPropagation()}
              aria-haspopup={isMobile ? "dialog" : undefined}
              onClick={(event) => { event.stopPropagation(); onPickPinColor(event.currentTarget); }}
              style={{
                ...timeLayout, flexShrink: 0, display: "inline-flex", alignItems: "center",
                flexDirection: isMobile ? "column" : "row", justifyContent: isMobile ? "center" : "flex-end",
                gap: isMobile ? 1 : 4, boxSizing: "border-box", height: isMobile ? 44 : 28,
                border: "none", background: "transparent", color: "var(--text-muted)", fontSize: 11, fontWeight: 600,
                lineHeight: "18px", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", cursor: "pointer", touchAction: "manipulation",
              }}
            >
              <PinIcon size={isMobile ? 16 : 13} fill="currentColor" aria-hidden="true" style={{ color: pinColorStyle.background, transform: "rotate(40deg)" }} />
              {formatShortRelativeTime(session.modified, locale)}
            </button>
          ) : <span data-session-time title={session.modified} style={{ flexShrink: 0, height: 18, boxSizing: "border-box", ...timeLayout, color: "var(--text-dim)", fontSize: 11, lineHeight: "18px", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>{formatShortRelativeTime(session.modified, locale)}</span>}
        </div>
      </div>
    </>
  );
}

export function SessionItem(props: SessionItemProps) {
  const selection = useSidebarSelection();
  // 切换模式时清掉行内菜单、编辑状态和未完成的滑动手势。
  return <SessionItemRow key={selection ? "select" : "browse"} {...props} selection={selection} />;
}

function SessionItemRow({ session, status, mobile, actions, tree = {}, project, selection }: SessionItemProps & { selection: ReturnType<typeof useSidebarSelection> }) {
  const inherited = selection?.inherited.has(session.id) ?? false;
  const disabled = inherited || selection?.locked;
  const toggleSelection = () => {
    if (!disabled) selection?.toggle(session.id);
  };
  const { isSelected, isRunning, isAwaitingInput, backgroundCommands, nextScheduledTaskAt, startingFirstMessage, isUnread, isPinned = false, isTopPinned = false, pinColor = DEFAULT_SESSION_PIN_COLOR } = status;
  const { enabled: isMobile, swipeOpen, onSwipeOpenChange } = mobile;
  const { onClick, onRenamed, onDeleted, onToggleTopPinned, onTogglePinned, onSetPinColor } = actions;
  const { depth = 0, hasChildren = false, collapsed = false, onToggleCollapse, subagentCount = 0 } = tree;
  const [hovered, setHovered] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<SidebarMenuAnchor | null>(null);
  const menuOpen = menuAnchor !== null;
  const [pinColorButton, setPinColorButton] = useState<HTMLButtonElement | null>(null);
  const rowHeight = sessionRowMinHeight(isMobile, hasChildren || subagentCount > 0);
  const displayFirstMessage = parseSkillMessage(session.firstMessage)?.displayText ?? session.firstMessage;
  const title = session.name || displayFirstMessage.slice(0, 50) || session.id.slice(0, 12);
  const mutations = useSessionItemMutations({ session, title, onRenamed, onDeleted, onDeleteError: actions.onDeleteError, onSwipeOpenChange });
  const showPinColorPicker = pinColorButton !== null && isPinned && !mutations.renaming && !mutations.confirmDelete;
  const swipeActionWidth = SESSION_SWIPE_ACTION_BUTTON_WIDTH * (onToggleTopPinned ? 4 : 3);
  const swipe = useSwipeActions({ enabled: !selection && isMobile && !mutations.renaming && !mutations.confirmDelete && !showPinColorPicker, open: !selection && swipeOpen, actionWidth: swipeActionWidth, onOpenChange: onSwipeOpenChange });

  // 右键时宿主（桌面壳、扩展）优先，没人认领时在指针处打开会话菜单，
  // 不再落到浏览器自带的右键菜单。行在确认删除、改名、选标记颜色时不挂这个处理器（见下方 onContextMenu）。
  const handleContextMenu = useCallback((event: MouseEvent<HTMLDivElement>) => {
    const handled = dispatchSessionRowContextMenu({ id: session.id, path: session.path, cwd: session.cwd, name: session.name, clientX: event.clientX, clientY: event.clientY, refresh: () => onRenamed?.() });
    event.preventDefault();
    event.stopPropagation();
    if (handled) return;
    setHovered(true);
    setMenuAnchor({ kind: "point", x: event.clientX, y: event.clientY });
  }, [onRenamed, session.cwd, session.id, session.name, session.path]);

  // 带修饰键或中键的点击交给浏览器语义：在新标签页打开该会话（d9adb38），普通点击在当前页切换。
  const openInNewTab = useCallback(() => {
    window.open(new URL(sessionDeepLink(session.id), window.location.href).toString(), "_blank", "noopener");
  }, [session.id]);
  const handleRowClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    if (mutations.confirmDelete || mutations.renaming || showPinColorPicker || swipe.consumeClick()) return;
    if (!isMobile && !session.transient && !isPlainActivation(event)) {
      event.preventDefault();
      openInNewTab();
      return;
    }
    onClick();
  }, [isMobile, mutations.confirmDelete, mutations.renaming, onClick, openInNewTab, session.transient, showPinColorPicker, swipe]);
  const handleRowAuxClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 1 || isMobile || session.transient || mutations.confirmDelete || mutations.renaming) return;
    event.preventDefault();
    openInNewTab();
  }, [isMobile, mutations.confirmDelete, mutations.renaming, openInNewTab, session.transient]);

  const prefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelPrefetchTimer = useCallback(() => {
    if (prefetchTimerRef.current !== null) {
      clearTimeout(prefetchTimerRef.current);
      prefetchTimerRef.current = null;
    }
  }, []);
  const canPrefetch = !selection && !isSelected && !session.transient && !mutations.confirmDelete && !mutations.renaming;
  // 悬停后若进入删除确认、改名或行被复用，取消原先排定的预取。
  useEffect(() => cancelPrefetchTimer, [cancelPrefetchTimer, canPrefetch, session.id, session.modified]);
  const handleRowPointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    swipe.pointerHandlers.onPointerDown?.(event);
    if (!canPrefetch || (event.pointerType === "mouse" && event.button !== 0)) return;
    cancelPrefetchTimer();
    prefetchSessionView(session.id, Date.parse(session.modified));
  }, [canPrefetch, cancelPrefetchTimer, session.id, session.modified, swipe.pointerHandlers]);
  const handleRowMouseEnter = useCallback(() => {
    if (isMobile) return;
    setHovered(true);
    if (!canPrefetch) return;
    cancelPrefetchTimer();
    prefetchTimerRef.current = setTimeout(() => {
      prefetchTimerRef.current = null;
      prefetchSessionView(session.id, Date.parse(session.modified));
    }, 100);
  }, [canPrefetch, cancelPrefetchTimer, isMobile, session.id, session.modified]);
  const handleRowMouseLeave = useCallback(() => {
    if (!isMobile) setHovered(false);
    cancelPrefetchTimer();
  }, [cancelPrefetchTimer, isMobile]);
  const stopAndToggleTopPin = onToggleTopPinned
    ? (event: MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      onSwipeOpenChange(false);
      onToggleTopPinned();
    }
    : undefined;
  const stopAndTogglePin = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onSwipeOpenChange(false);
    onTogglePinned?.();
  };
  const stopAndRename = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    setMenuAnchor(null);
    mutations.beginRename();
  };
  const stopAndDelete = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    setMenuAnchor(null);
    mutations.requestDelete(!isMobile && event.shiftKey);
  };

  // Pin 只给图钉和右侧色条上色，整行底色仍跟随普通会话的悬停和选中态。
  const pinAccent = isPinned && !mutations.confirmDelete ? SESSION_PIN_COLORS[pinColor].background : undefined;
  const rowHighlighted = hovered || menuOpen;
  const rowBackground = rowHighlighted ? "var(--bg-hover)" : isMobile ? "var(--bg)" : "transparent";

  const colorPicker = showPinColorPicker ? (
    <SessionPinColorPicker
      selected={pinColor} mobile={isMobile} opener={pinColorButton}
      onSelect={(color) => { setPinColorButton(null); onSetPinColor?.(color); }}
      onUnpin={() => { setPinColorButton(null); onTogglePinned?.(); }}
      onClose={() => setPinColorButton(null)}
    />
  ) : null;
  return (
    <div style={{ minHeight: rowHeight, position: "relative" }}
      onClick={selection ? toggleSelection : undefined}
      onDragStart={selection ? (event) => { event.preventDefault(); event.stopPropagation(); } : undefined}
    >
      {/* 状态槽放在卡片左侧那段空白里：不挤动卡片内的模型图标与标题，深度缩进也不影响它的位置。
          `left: -16` 是行容器到最前面空白区的偏移；内层仍裁切左滑操作。 */}
      <span data-session-status style={{ position: "absolute", left: -16, top: 0, bottom: 0, width: 14, display: "flex", alignItems: "center", justifyContent: "center" }}>
        <SessionRunIndicator isRunning={isRunning} isAwaitingInput={isAwaitingInput} backgroundCommands={backgroundCommands ?? 0} />
        {!isRunning && <SessionStatusIndicator backgroundCommands={backgroundCommands ?? 0} nextScheduledTaskAt={nextScheduledTaskAt ?? null} isUnread={isUnread} />}
      </span>
    <div draggable={!selection && !isMobile && !mutations.renaming && !mutations.confirmDelete} style={{ minHeight: rowHeight, padding: "1px 0", boxSizing: "border-box", position: "relative", overflow: "hidden" }}>
      {!selection && isMobile && !mutations.confirmDelete && !mutations.renaming && <SessionSwipeActions open={swipeOpen} revealed={swipeOpen || swipe.dragging || swipe.offset !== 0} isPinned={isPinned} isTopPinned={isTopPinned} onToggleTopPinned={stopAndToggleTopPin} onTogglePinned={stopAndTogglePin} onRename={stopAndRename} onDelete={stopAndDelete} />}
      <div
        data-session-row
        data-session-id={session.id}
        {...(selection ? {} : swipe.pointerHandlers)}
        onPointerDown={selection ? undefined : handleRowPointerDown}
        onClick={selection ? undefined : handleRowClick}
        onAuxClick={selection ? undefined : handleRowAuxClick}
        onContextMenu={selection || isMobile || mutations.confirmDelete || mutations.renaming || showPinColorPicker ? undefined : handleContextMenu}
        onMouseEnter={handleRowMouseEnter}
        onMouseLeave={handleRowMouseLeave}
        style={{ width: "100%", minHeight: rowHeight - 2, boxSizing: "border-box", display: "flex", position: "relative", zIndex: 1, alignItems: "center", paddingLeft: depth > 0 ? depth * 12 + 10 : 10, paddingRight: 8, borderRadius: 7, cursor: disabled || mutations.confirmDelete || mutations.renaming ? "default" : "pointer",
          // 选中态是内缩圆角浅蓝块，不再画通栏底色和左侧蓝条。移动端底色必须不透明：
          // 左滑按钮就在它下面，半透明（深色主题的选中色）会让按钮透出来。
          background: mutations.confirmDelete ? "color-mix(in srgb, #ef4444 8%, var(--bg-panel))" : isSelected ? (isMobile ? "linear-gradient(var(--session-selected-bg), var(--session-selected-bg)) var(--bg)" : "var(--session-selected-bg)") : rowBackground,
          boxShadow: mutations.confirmDelete ? "inset 0 0 0 1px rgba(239,68,68,0.45)" : undefined,
          transform: isMobile && !selection ? `translateX(${swipe.offset}px)` : "none", transition: swipe.dragging ? "none" : "background 0.1s, transform 0.18s ease-out", touchAction: isMobile ? "pan-y" : "auto", willChange: isMobile ? "transform" : "auto", gap: 6, overflow: "hidden" }}
      >
        {selection && (
          <input
            type="checkbox"
            aria-label={title}
            checked={inherited || selection.selected.has(session.id)}
            disabled={disabled}
            onClick={(event) => event.stopPropagation()}
            onChange={toggleSelection}
            style={{ flexShrink: 0, margin: 0, accentColor: "var(--accent)", cursor: "inherit" }}
          />
        )}
        {pinAccent && (
          <span data-session-pin-stripe aria-hidden="true" style={{ position: "absolute", right: 0, top: 5, bottom: 5, width: 3, borderRadius: 3, background: pinAccent, pointerEvents: "none" }} />
        )}
        {mutations.deleteStep ? (
          <SessionDeleteConfirm pending={mutations.deleting} title={title} step={mutations.deleteStep} onChoose={mutations.chooseDeleteMode} onConfirm={(mode) => void mutations.performDelete(mode)} onBack={mutations.backToDeleteChoice} onCancel={mutations.cancelDelete} />
        ) : mutations.renaming ? (
          <SessionRenameInput inputRef={mutations.renameInputRef} value={mutations.renameValue} onChange={mutations.setRenameValue} onCommit={() => void mutations.commitRename()} onCancel={mutations.cancelRename} />
        ) : !isMobile && colorPicker ? (
          colorPicker
        ) : (
          <SessionRowContent
            session={session}
            view={{
              title,
              status: { isSelected, isRunning, isAwaitingInput, backgroundCommands, nextScheduledTaskAt, startingFirstMessage, isUnread, isPinned, isTopPinned, pinColor },
              isMobile,
              selecting: selection !== null,
              hovered,
              menuAnchor,
              tree: { depth, hasChildren, collapsed, subagentCount },
              project,
            }}
            actions={{ onToggleCollapse, onMenuAnchorChange: setMenuAnchor, onToggleTopPinned: stopAndToggleTopPin, onTogglePinned: stopAndTogglePin, onPickPinColor: (button) => { if (!swipe.consumeClick()) setPinColorButton(button); }, onRename: stopAndRename, onDelete: stopAndDelete }}
          />
        )}
      </div>
    </div>
      {/* 手机保留原行和触发按钮，面板通过 SidebarMenu 挂到抽屉外。 */}
      {isMobile && colorPicker}
    </div>
  );
}
