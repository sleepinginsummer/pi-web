"use client";

import { MoreHorizontal } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { SidebarMenu } from "./SidebarMenu";

/**
 * 侧栏一级入口。一次只显示一个视图，互斥切换。
 * 顺序固定：消息 → 置顶 → 团队 → 项目。
 */
export type SidebarRailView = "messages" | "pinned" | "teams" | "projects";

export interface SidebarRailCount {
  unread: number;
  ask: number;
  running: boolean;
}

export type SidebarRailCounts = Record<SidebarRailView, SidebarRailCount>;

const ICONS: Record<SidebarRailView, ReactNode> = {
  messages: (
    <>
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </>
  ),
  pinned: (
    <>
      <path d="M12 17v5" />
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
    </>
  ),
  teams: (
    <>
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
      <path d="M16 3.13a4 4 0 0 1 0 7.75" />
    </>
  ),
  projects: (
    <>
      <path d="m12 2 9 5-9 5-9-5 9-5" />
      <path d="m3 12 9 5 9-5" />
      <path d="m3 17 9 5 9-5" />
    </>
  ),
};

const TRASH_ICON = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <polyline points="3 6 5 6 21 6" />
    <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
    <path d="M10 11v6M14 11v6" />
    <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
  </svg>
);

const SETTINGS_ICON = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
  </svg>
);

const ORDER: SidebarRailView[] = ["messages", "pinned", "teams", "projects"];

const LABEL_KEYS: Record<SidebarRailView, string> = {
  messages: "sidebar.messages",
  pinned: "sidebar.pinned",
  teams: "sidebar.teams",
  projects: "sidebar.projects",
};

function RailBadges({ count, onJump }: { count: SidebarRailCount; onJump?: () => void }) {
  if (!count.running && count.unread === 0 && count.ask === 0) return null;
  return (
    <>
      {count.running && <span className="sidebar-rail-run" title="有运行中的会话" aria-hidden="true" />}
      {count.unread > 0 && (
        <span
          className="sidebar-rail-badge is-unread"
          title="双击定位下一个未读会话"
          onDoubleClick={(event) => {
            // 双击也会触发两次 click：别再让它在下面把视图切一遍。
            event.stopPropagation();
            onJump?.();
          }}
        >{count.unread > 99 ? "99+" : count.unread}</span>
      )}
      {count.ask > 0 && (
        <span className="sidebar-rail-badge is-ask">{count.ask > 99 ? "99+" : count.ask}</span>
      )}
    </>
  );
}

export function SidebarRail({
  view,
  counts,
  onChange,
  onOpenTrash,
  onOpenSettings,
  onUnreadDoubleClick,
  variant = "vertical",
  brand,
}: {
  view: SidebarRailView;
  counts: SidebarRailCounts;
  onChange: (view: SidebarRailView) => void;
  onOpenTrash: () => void;
  onOpenSettings: () => void;
  /** 双击红点：在该视图的未读会话里依次定位（到底回到第一个）。 */
  onUnreadDoubleClick?: (view: SidebarRailView) => void;
  variant?: "vertical" | "horizontal";
  brand?: ReactNode;
}) {
  const { t } = useI18n();
  const horizontal = variant === "horizontal";
  // 横向（移动端抽屉顶部）把回收站和设置收进右侧 ⋯，四个标签均分剩下的宽度。
  const moreRef = useRef<HTMLButtonElement>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [moreAnchor, setMoreAnchor] = useState<{ left: number; top: number; right: number; bottom: number } | null>(null);
  return (
    <nav
      className={`sidebar-rail${horizontal ? " is-horizontal" : ""}`}
      aria-label={t("sidebar.title")}
    >
      {!horizontal && brand}
      <div className="sidebar-rail-items" role="tablist" aria-orientation={horizontal ? "horizontal" : "vertical"}>
        {ORDER.map((item) => {
          const active = item === view;
          return (
            <button
              key={item}
              type="button"
              role="tab"
              aria-selected={active}
              className={`sidebar-rail-item${active ? " is-active" : ""}`}
              onClick={() => onChange(item)}
              title={t(LABEL_KEYS[item])}
            >
              <span className="sidebar-rail-icon">
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  {ICONS[item]}
                </svg>
                <RailBadges count={counts[item]} onJump={onUnreadDoubleClick ? () => onUnreadDoubleClick(item) : undefined} />
              </span>
              <span className="sidebar-rail-label">{t(LABEL_KEYS[item])}</span>
            </button>
          );
        })}
      </div>
      <div className="sidebar-rail-spacer" />
      {horizontal ? (
        <div className="sidebar-rail-tools">
          <button
            ref={moreRef}
            type="button"
            className="sidebar-rail-tool"
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            title={t("sidebar.moreActions")}
            aria-label={t("sidebar.moreActions")}
            onClick={() => {
              const rect = moreRef.current?.getBoundingClientRect();
              if (rect) setMoreAnchor({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
              setMoreOpen((open) => !open);
            }}
          >
            <MoreHorizontal size={18} strokeWidth={2} aria-hidden="true" />
          </button>
          <SidebarMenu
            open={moreOpen}
            anchor={moreAnchor ? { kind: "rect", rect: moreAnchor, align: "end" } : null}
            sheet={false}
            ariaLabel={t("sidebar.moreActions")}
            items={[
              { type: "item", id: "trash", label: t("trash.title"), icon: TRASH_ICON, onSelect: onOpenTrash },
              { type: "item", id: "settings", label: t("common.settings"), icon: SETTINGS_ICON, onSelect: onOpenSettings },
            ]}
            cancelLabel={t("sidebar.cancel")}
            returnFocusTo={moreRef.current}
            width={180}
            onClose={() => setMoreOpen(false)}
          />
        </div>
      ) : (
        <div className="sidebar-rail-tools">
          <button type="button" className="sidebar-rail-tool" onClick={onOpenTrash} title={t("trash.title")} aria-label={t("trash.title")}>
            {TRASH_ICON}
          </button>
          <button type="button" className="sidebar-rail-tool" onClick={onOpenSettings} title={t("common.settings")} aria-label={t("common.settings")}>
            {SETTINGS_ICON}
          </button>
        </div>
      )}
    </nav>
  );
}
