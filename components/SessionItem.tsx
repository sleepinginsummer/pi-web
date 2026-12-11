"use client";

import { ArrowUpToLine, MoreHorizontal, Pin as PinIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import { useI18n } from "@/hooks/useI18n";
import { formatRelativeTime, formatShortRelativeTime } from "@/lib/i18n/format";
import { sessionRowHeight } from "@/lib/session-row-metrics";
import { useSessionItemMutations, type SessionDeleteMode, type SessionDeleteStep } from "@/hooks/useSessionItemMutations";
import { useSwipeActions } from "@/hooks/useSwipeActions";
import { dispatchSessionRowContextMenu } from "@/lib/session-row-context-menu";
import { isPlainActivation, sessionDeepLink } from "@/lib/session-links";
import { prefetchSessionContext } from "@/lib/session-load-client";
import { DEFAULT_SESSION_PIN_COLOR, SESSION_PIN_COLOR_IDS, SESSION_PIN_COLORS, type SessionPinColor } from "@/lib/sidebar-preference-state";
import { parseSkillMessage } from "@/lib/skill-block";
import type { SessionInfo } from "@/lib/types";
import { lookupModelDisplayName, ModelBrandIcon, useResolvedModelBrandIcon } from "./ModelBrandIcon";
import { SidebarMenu, type SidebarMenuAnchor, type SidebarMenuItem } from "./SidebarMenu";

// 滑开的操作按钮带文字（置顶 / 标记 / 改名 / 删除），比纯图标宽一些。
const SESSION_SWIPE_ACTION_BUTTON_WIDTH = 56;
// 桌面悬停只露出两个无框小按钮（置顶 + ⋯），改名、删除收进 ⋯ 菜单，标题不被挤短。
const DESKTOP_ACTION_BUTTON_WIDTH = 24;
const DESKTOP_ACTION_GAP = 2;
const DESKTOP_ACTION_COUNT = 2;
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
  onTogglePinned?: () => void;
  onToggleTopPinned?: () => void;
  onSetPinColor?: (color: SessionPinColor) => void;
}

interface SessionItemTreeState {
  depth?: number;
  hasChildren?: boolean;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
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

function SessionActionButton({ mobile, open, label, shortLabel, pressed, tone, onClick, children, buttonRef, expanded }: {
  mobile: boolean;
  open: boolean;
  label: string;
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
      title={label}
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
function SessionSwipeActions({ open, revealed, height, isPinned, isTopPinned, onToggleTopPinned, onTogglePinned, onRename, onDelete }: {
  open: boolean;
  /** 正在滑或已经滑开。 */
  revealed: boolean;
  height: number;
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
    <div data-session-swipe-actions aria-hidden={!open} style={{ position: "absolute", inset: "0 0 0 auto", width: swipeWidth, height, display: "flex", zIndex: 0, visibility: revealed ? "visible" : "hidden" }}>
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
 * 桌面悬停操作：一个置顶（没有独立置顶区时是「标记」）+ ⋯ 菜单。
 * 菜单经 `SidebarMenu` 挂到 body，不受虚拟行的 overflow 裁切。
 * 菜单的位置由行持有：⋯ 打开时贴着按钮，右键打开时（`SessionItem.handleContextMenu`）在指针处，
 * 两条路是同一份菜单。
 */
function DesktopSessionActions({ isPinned, isTopPinned, menuAnchor, onMenuAnchorChange, onToggleTopPinned, onTogglePinned, onRename, onDelete }: {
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
    { type: "separator", id: "sep" },
    { type: "item", id: "delete", label: t("sidebar.delete"), title: t("sidebar.deleteWithShiftClick"), danger: true, icon: <DeleteIcon size={14} />, onSelect: (event) => onDelete(synthetic(event.shiftKey)) },
  ];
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
 * 同一位置只显示一个状态，优先级：等待输入 > agent 运行中 > 后台命令 > 未读 > 待触发定时任务 > 修改时间。
 * agent 运行或等待输入时若还有后台命令，在图标角上加灰点。定时任务排在未读之后：它只是在等。
 */
/** 运行状态单独渲染在行首（模型图标前面）：运行中、等在扩展对话框上的会话一眼能看到。
 * 它和下面的状态指示互斥，所以右侧那份不再重复判断运行。 */
function SessionRunIndicator({ isRunning, isAwaitingInput, backgroundCommands }: {
  isRunning?: boolean;
  isAwaitingInput?: boolean;
  backgroundCommands: number;
}) {
  if (isRunning && isAwaitingInput) return <BackgroundCommandBadge count={backgroundCommands}><AwaitingInputSessionIndicator /></BackgroundCommandBadge>;
  if (isRunning) return <BackgroundCommandBadge count={backgroundCommands}><RunningSessionIndicator /></BackgroundCommandBadge>;
  return null;
}

function SessionStatusIndicator({ modified, backgroundCommands, nextScheduledTaskAt, isUnread, compact = false }: {
  modified: string;
  /** 单行会话行：时间在右侧另显示，这里只出状态图标，没有状态时不占位。 */
  compact?: boolean;
  backgroundCommands: number;
  nextScheduledTaskAt: number | null;
  isUnread?: boolean;
}) {
  const { locale } = useI18n();
  if (backgroundCommands > 0) return <BackgroundCommandSessionIndicator count={backgroundCommands} />;
  if (isUnread) return <UnreadSessionIndicator />;
  if (nextScheduledTaskAt !== null) {
    if (compact) return <ScheduledTaskSessionIndicator at={nextScheduledTaskAt} />;
    return <><ScheduledTaskSessionIndicator at={nextScheduledTaskAt} /><span title={modified}>{formatRelativeTime(modified, locale)}</span></>;
  }
  if (compact) return null;
  return <span title={modified}>{formatRelativeTime(modified, locale)}</span>;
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

function SessionDeleteConfirm({ title, step, onChoose, onConfirm, onBack, onCancel }: {
  title: string;
  step: SessionDeleteStep;
  onChoose: (mode: SessionDeleteMode) => void;
  onConfirm: (mode: SessionDeleteMode) => void;
  onBack: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const shortTitle = title.slice(0, 22) + (title.length > 22 ? "…" : "");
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

function SessionPinColorPicker({ selected, onSelect, onClose }: {
  selected: SessionPinColor;
  onSelect: (color: SessionPinColor) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      role="group"
      aria-label={t("sidebar.pinColor")}
      data-session-pin-colors
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => { if (event.key === "Escape") onClose(); }}
      style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 2 }}
    >
      {SESSION_PIN_COLOR_IDS.map((color) => (
        <button
          key={color}
          type="button"
          autoFocus={color === selected}
          title={t(`sidebar.pinColor.${color}`)}
          aria-label={t(`sidebar.pinColor.${color}`)}
          aria-pressed={color === selected}
          data-session-pin-color={color}
          onClick={() => onSelect(color)}
          style={{ flex: "1 1 0", minWidth: 0, maxWidth: 28, height: 32, display: "flex", alignItems: "center", justifyContent: "center", padding: 0, background: "none", border: "none", cursor: "pointer" }}
        >
          <span aria-hidden="true" style={{ width: 16, height: 16, borderRadius: "50%", background: SESSION_PIN_COLORS[color].background, boxShadow: color === selected ? "0 0 0 2px var(--bg), 0 0 0 3.5px var(--text-muted)" : "none" }} />
        </button>
      ))}
    </div>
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

function SessionRowContent({ session, view, actions }: {
  session: SessionInfo;
  view: {
    title: string;
    status: Required<Pick<SessionItemStatus, "isSelected" | "isPinned" | "isTopPinned">> & Pick<SessionItemStatus, "isRunning" | "isAwaitingInput" | "backgroundCommands" | "nextScheduledTaskAt" | "isUnread" | "startingFirstMessage" | "pinColor">;
    isMobile: boolean;
    hovered: boolean;
    menuAnchor: SidebarMenuAnchor | null;
    tree: Required<Pick<SessionItemTreeState, "depth" | "hasChildren" | "collapsed">>;
    project?: { name: string; path: string };
  };
  actions: {
    onToggleCollapse?: () => void;
    onMenuAnchorChange: (anchor: SidebarMenuAnchor | null) => void;
    onToggleTopPinned?: (event: MouseEvent<HTMLButtonElement>) => void;
    onTogglePinned: (event: MouseEvent<HTMLButtonElement>) => void;
    onPickPinColor: () => void;
    onRename: (event: MouseEvent<HTMLButtonElement>) => void;
    onDelete: (event: MouseEvent<HTMLButtonElement>) => void;
  };
}) {
  const { status, isMobile, hovered, menuAnchor, tree, project } = view;
  const menuOpen = menuAnchor !== null;
  const { isSelected, isRunning, backgroundCommands = 0, nextScheduledTaskAt = null, isUnread, isPinned, isTopPinned, startingFirstMessage } = status;
  const { depth, hasChildren, collapsed } = tree;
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
  // 标题单行省略，时间卡片单独保留宽度，标记颜色仍可点击选择。
  const branchLine = session.currentBranch ? `\n${session.isWorktree ? "Worktree" : "当前分支"}: ${session.currentBranch}` : "";
  const rowTooltip = `${title}\n${formatRelativeTime(session.modified, locale)} · ${t("sidebar.messagesCount", { count: session.messageCount })}${project ? ` · ${project.path}` : ""}${branchLine}`;
  const showActions = !isMobile && (hovered || menuOpen);
  return (
    <>
      {depth > 0 && (
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }} aria-hidden="true"><rect x="5" y="7" width="14" height="11" rx="2" /><path d="M9 11h.01M15 11h.01M9 15h6M12 7V4M10 4h4" /></svg>
      )}
      <div title={rowTooltip} style={{ position: "relative", flex: 1, minWidth: 0, height: "100%", display: "flex", alignItems: "center", gap: 8, boxSizing: "border-box" }}>
        {modelBrandIcon && <ModelBrandIcon resolved={modelBrandIcon} size={14} title={modelTooltip} />}
        <div data-session-title-flow style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", color: isSelected ? "var(--session-selected-text)" : "var(--text)", fontSize: isMobile ? 14 : 13, fontWeight: isSelected ? 600 : isUnread ? 500 : 400, lineHeight: "18px" }}>
          {isPinned ? (
            <button type="button" data-session-pin-marker data-session-time title={t("sidebar.pinColor")} aria-label={t("sidebar.pinColor")} onPointerDown={(event) => event.stopPropagation()} onClick={(event) => { event.stopPropagation(); onPickPinColor(); }} style={{ order: 3, flexShrink: 0, display: "inline-flex", alignItems: "center", justifyContent: "flex-end", boxSizing: "border-box", height: 18, marginLeft: 8, padding: "0 5px", border: "none", borderRadius: 4, background: `color-mix(in srgb, ${pinColorStyle.background} 18%, var(--bg-panel))`, color: `color-mix(in srgb, ${pinColorStyle.background} 65%, var(--text))`, fontSize: 11, lineHeight: "18px", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", cursor: "pointer", touchAction: "manipulation" }}>
              {formatShortRelativeTime(session.modified, locale)}
            </button>
          ) : <span data-session-time title={session.modified} style={{ order: 3, flexShrink: 0, height: 18, boxSizing: "border-box", padding: "0 5px", textAlign: "right", marginLeft: 8, color: "var(--text-dim)", fontSize: 11, lineHeight: "18px", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>{formatShortRelativeTime(session.modified, locale)}</span>}
          <span data-session-title style={{ order: 0, flex: 1, minWidth: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{title}</span>
        <span data-session-meta style={{ order: 1, maxWidth: "35%", overflow: "hidden", color: "var(--text-dim)", fontSize: 10, whiteSpace: "nowrap", visibility: showActions ? "hidden" : "visible" }}>
          {!isRunning && <SessionStatusIndicator modified={session.modified} backgroundCommands={backgroundCommands} nextScheduledTaskAt={nextScheduledTaskAt} isUnread={isUnread} compact />}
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
        {!isMobile && (
          <div
            data-session-actions
            style={{
              position: "relative",
              top: 0,
              right: 0,
              order: 2,
              flexShrink: 0,
              display: showActions ? "flex" : "none",
              width: DESKTOP_SESSION_ACTIONS_WIDTH,
              height: 24,
              background: "var(--bg-panel)",
              borderRadius: 5,
              visibility: showActions ? "visible" : "hidden",
              // 操作与时间卡片并排，出现时只压缩标题，不遮住时间或选色入口。
              pointerEvents: "none",
              zIndex: 2,
            }}
          >
            {showActions && (
              <DesktopSessionActions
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
      </div>
      {hasChildren && (
        <button type="button" onClick={(event) => { event.stopPropagation(); onToggleCollapse?.(); }} title={collapsed ? "Expand forks" : "Collapse forks"} style={{ width: 20, height: 20, display: "flex", alignItems: "center", justifyContent: "center", padding: 0, flexShrink: 0, background: "none", border: "none", color: "var(--text-dim)", transform: collapsed ? "rotate(-90deg)" : "none", transition: "transform 0.15s" }}><svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="2 3.5 5 6.5 8 3.5" /></svg></button>
      )}
    </>
  );
}

export function SessionItem({ session, status, mobile, actions, tree = {}, project }: SessionItemProps) {
  const { isSelected, isRunning, isAwaitingInput, backgroundCommands, nextScheduledTaskAt, startingFirstMessage, isUnread, isPinned = false, isTopPinned = false, pinColor = DEFAULT_SESSION_PIN_COLOR } = status;
  const { enabled: isMobile, swipeOpen, onSwipeOpenChange } = mobile;
  const { onClick, onRenamed, onDeleted, onToggleTopPinned, onTogglePinned, onSetPinColor } = actions;
  const { depth = 0, hasChildren = false, collapsed = false, onToggleCollapse } = tree;
  const [hovered, setHovered] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<SidebarMenuAnchor | null>(null);
  const menuOpen = menuAnchor !== null;
  const [pinColorPickerOpen, setPinColorPickerOpen] = useState(false);
  const rowHeight = sessionRowHeight(isMobile);
  const displayFirstMessage = parseSkillMessage(session.firstMessage)?.displayText ?? session.firstMessage;
  const title = session.name || displayFirstMessage.slice(0, 50) || session.id.slice(0, 12);
  const mutations = useSessionItemMutations({ session, title, onRenamed, onDeleted, onSwipeOpenChange });
  const showPinColorPicker = pinColorPickerOpen && isPinned && !mutations.renaming && !mutations.confirmDelete;
  const swipeActionWidth = SESSION_SWIPE_ACTION_BUTTON_WIDTH * (onToggleTopPinned ? 4 : 3);
  const swipe = useSwipeActions({ enabled: isMobile && !mutations.renaming && !mutations.confirmDelete && !showPinColorPicker, open: swipeOpen, actionWidth: swipeActionWidth, onOpenChange: onSwipeOpenChange });

  // 右键：宿主（桌面壳、扩展）先认领自己的菜单；没人认领时在指针处打开与 ⋯ 相同的菜单，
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
  useEffect(() => cancelPrefetchTimer, [cancelPrefetchTimer]);

  const canPrefetch = !isSelected && !session.transient && !mutations.confirmDelete && !mutations.renaming;
  const handleRowPointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    swipe.pointerHandlers.onPointerDown?.(event);
    if (!canPrefetch || (event.pointerType === "mouse" && event.button !== 0)) return;
    cancelPrefetchTimer();
    prefetchSessionContext(session.id);
  }, [canPrefetch, cancelPrefetchTimer, session.id, swipe.pointerHandlers]);
  const handleRowMouseEnter = useCallback(() => {
    if (isMobile) return;
    setHovered(true);
    if (!canPrefetch) return;
    cancelPrefetchTimer();
    prefetchTimerRef.current = setTimeout(() => {
      prefetchTimerRef.current = null;
      prefetchSessionContext(session.id);
    }, 100);
  }, [canPrefetch, cancelPrefetchTimer, isMobile, session.id]);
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

  return (
    <div style={{ height: rowHeight, position: "relative" }}>
      {/* 利用卡片左侧原有缩进，不挤动卡片、模型图标与标题；内层仍裁切左滑操作。 */}
      <span data-session-run-status style={{ position: "absolute", left: -16, top: 0, height: rowHeight, width: 14, display: "flex", alignItems: "center", justifyContent: "center" }}>
        <SessionRunIndicator isRunning={isRunning} isAwaitingInput={isAwaitingInput} backgroundCommands={backgroundCommands ?? 0} />
      </span>
    <div draggable={!isMobile && !mutations.renaming} style={{ height: rowHeight, position: "relative", overflow: "hidden" }}>
      {isMobile && !mutations.confirmDelete && !mutations.renaming && <SessionSwipeActions open={swipeOpen} revealed={swipeOpen || swipe.dragging || swipe.offset !== 0} height={rowHeight} isPinned={isPinned} isTopPinned={isTopPinned} onToggleTopPinned={stopAndToggleTopPin} onTogglePinned={stopAndTogglePin} onRename={stopAndRename} onDelete={stopAndDelete} />}
      <div
        data-session-row
        data-session-id={session.id}
        {...swipe.pointerHandlers}
        onPointerDown={handleRowPointerDown}
        onClick={handleRowClick}
        onAuxClick={handleRowAuxClick}
        onContextMenu={isMobile || mutations.confirmDelete || mutations.renaming || showPinColorPicker ? undefined : handleContextMenu}
        onMouseEnter={handleRowMouseEnter}
        onMouseLeave={handleRowMouseLeave}
        style={{ width: "100%", height: rowHeight - 2, marginTop: 1, boxSizing: "border-box", display: "flex", position: "relative", zIndex: 1, alignItems: "center", paddingLeft: depth > 0 ? depth * 12 + 10 : 10, paddingRight: 8, borderRadius: 7, cursor: mutations.confirmDelete || mutations.renaming ? "default" : "pointer",
          // 选中态是内缩圆角浅蓝块，不再画通栏底色和左侧蓝条。移动端底色必须不透明：
          // 左滑按钮就在它下面，半透明（深色主题的选中色）会让按钮透出来。
          background: mutations.confirmDelete ? "color-mix(in srgb, #ef4444 8%, var(--bg-panel))" : isSelected ? (isMobile ? "linear-gradient(var(--session-selected-bg), var(--session-selected-bg)) var(--bg)" : "var(--session-selected-bg)") : hovered || menuOpen ? "var(--bg-hover)" : isMobile ? "var(--bg)" : "transparent",
          boxShadow: mutations.confirmDelete ? "inset 0 0 0 1px rgba(239,68,68,0.45)" : undefined,
          transform: isMobile ? `translateX(${swipe.offset}px)` : "none", transition: swipe.dragging ? "none" : "background 0.1s, transform 0.18s ease-out", touchAction: isMobile ? "pan-y" : "auto", willChange: isMobile ? "transform" : "auto", opacity: mutations.deleting ? 0.5 : 1, gap: 6, overflow: "hidden" }}
      >
        {mutations.deleteStep ? (
          <SessionDeleteConfirm title={title} step={mutations.deleteStep} onChoose={mutations.chooseDeleteMode} onConfirm={(mode) => void mutations.performDelete(mode)} onBack={mutations.backToDeleteChoice} onCancel={mutations.cancelDelete} />
        ) : mutations.renaming ? (
          <SessionRenameInput inputRef={mutations.renameInputRef} value={mutations.renameValue} onChange={mutations.setRenameValue} onCommit={() => void mutations.commitRename()} onCancel={mutations.cancelRename} />
        ) : showPinColorPicker ? (
          <SessionPinColorPicker selected={pinColor} onSelect={(color) => { setPinColorPickerOpen(false); onSetPinColor?.(color); }} onClose={() => setPinColorPickerOpen(false)} />
        ) : (
          <SessionRowContent
            session={session}
            view={{
              title,
              status: { isSelected, isRunning, isAwaitingInput, backgroundCommands, nextScheduledTaskAt, startingFirstMessage, isUnread, isPinned, isTopPinned, pinColor },
              isMobile,
              hovered,
              menuAnchor,
              tree: { depth, hasChildren, collapsed },
              project,
            }}
            actions={{ onToggleCollapse, onMenuAnchorChange: setMenuAnchor, onToggleTopPinned: stopAndToggleTopPin, onTogglePinned: stopAndTogglePin, onPickPinColor: () => setPinColorPickerOpen(true), onRename: stopAndRename, onDelete: stopAndDelete }}
          />
        )}
      </div>
    </div>
    </div>
  );
}
