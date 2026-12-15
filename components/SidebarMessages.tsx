"use client";

import { useMemo, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { SidebarMessage, SidebarMessageKind } from "@/hooks/useSidebarMessages";
import { CheckIcon, TrashIcon } from "./SidebarIcons";

/**
 * 侧栏「消息」视图：数据来自 `useSidebarMessages`（事件级记录 + 已读状态），
 * 这里只负责展示：未读在上，已读可折叠（保留最近 30 条），单条可移除。
 */
const KIND_DOT: Record<SidebarMessageKind, string> = {
  ask: "var(--wait, #d97706)",
  unread: "var(--accent)",
  notify: "var(--accent)",
  done: "var(--text-dim)",
};

const KIND_LABEL_KEYS: Record<SidebarMessageKind, string> = {
  ask: "sidebar.agentAwaitingInput",
  unread: "sidebar.newActivity",
  notify: "sidebar.notifyLabel",
  done: "sidebar.doneLabel",
};

function relativeTime(timestamp: number, t: (key: string, vars?: Record<string, string | number>) => string): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "";
  const minutes = Math.max(0, Math.round((Date.now() - timestamp) / 60_000));
  if (minutes < 1) return t("sidebar.justNow");
  if (minutes < 60) return t("sidebar.minutesAgo", { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t("sidebar.hoursAgo", { count: hours });
  return t("sidebar.daysAgo", { count: Math.round(hours / 24) });
}

function MessageRow({
  message,
  onOpen,
  onRemove,
  removeLabel,
  timeLabel,
  available,
  unavailableHint,
  live,
}: {
  message: SidebarMessage;
  onOpen: (message: SidebarMessage) => void;
  onRemove: (message: SidebarMessage) => void;
  /** 会话还在列表里才打得开；归档或删除后只留标题快照，行要灰掉。 */
  available: boolean;
  unavailableHint: string;
  removeLabel: string;
  timeLabel: string;
  /**
   * 会话当前的会话名与项目名。记录里的这两项是建记录那一刻的快照，新会话当时可能还没有
   * 名字、项目也是空的，行上就会只剩时间、看不出是哪一个会话。
   */
  live: { title: string; project: string } | null;
}) {
  const { t } = useI18n();
  // 记录里的会话名/项目名是快照，会话还在就按当前数据展示（新会话建记录时还叫不出名字）。
  const title = message.text || live?.title || message.title || t("sidebar.untitledSession");
  const project = live?.project || message.project;
  // 不可用的行不渲染成按钮：点了打不开任何东西，灰掉比留一个死按钮更老实。
  const body = (
    <>
      <span className="sidebar-msg-dot" style={{ background: KIND_DOT[message.kind] }} aria-hidden="true" />
      <span className="sidebar-msg-body">
        <span className="sidebar-msg-title">{title}</span>
        <span className="sidebar-msg-meta">
          <span>{t(KIND_LABEL_KEYS[message.kind])}</span>
          <span>·</span>
          <span>{project}</span>
          <span>·</span>
          <span>{timeLabel}</span>
          {!available && (
            <>
              <span>·</span>
              <span>{unavailableHint}</span>
            </>
          )}
        </span>
      </span>
    </>
  );
  return (
    <div className={`sidebar-msg is-${message.kind}${available ? "" : " is-unavailable"}`}>
      {available ? (
        <button type="button" className="sidebar-msg-main" onClick={() => onOpen(message)}>
          {body}
        </button>
      ) : (
        <div className="sidebar-msg-main" title={unavailableHint} aria-disabled="true">
          {body}
        </div>
      )}
      <button
        type="button"
        className="sidebar-msg-remove"
        title={removeLabel}
        aria-label={removeLabel}
        onClick={() => onRemove(message)}
      >
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <path d="M18 6 6 18M6 6l12 12" />
        </svg>
      </button>
    </div>
  );
}

export function SidebarMessages({
  messages,
  onOpen,
  onMarkAllRead,
  onClearAll,
  onRemove,
  sessionAvailable,
  describeLive,
}: {
  messages: readonly SidebarMessage[];
  onOpen: (message: SidebarMessage) => void;
  onMarkAllRead: () => void;
  onClearAll: () => void;
  onRemove: (message: SidebarMessage) => void;
  /** 会话是否还存在于侧栏列表里；归档或删除后消息只作历史留着，点了也打不开。 */
  sessionAvailable: (sessionId: string) => boolean;
  /** 会话当前的会话名与项目名；会话归档/删除后返回 null，行上沿用记录里的快照。 */
  describeLive?: (sessionId: string) => { title: string; project: string } | null;
}) {
  const { t } = useI18n();
  const [showRead, setShowRead] = useState(false);
  const pending = useMemo(() => messages.filter((message) => !message.read), [messages]);
  const read = useMemo(() => messages.filter((message) => message.read), [messages]);
  const removeLabel = t("sidebar.removeMessage");
  const unavailableHint = t("sidebar.sessionGone");

  return (
    <div className="sidebar-messages">
      {(pending.length > 0 || read.length > 0) && (
        <div className="sidebar-msg-toolbar">
          {pending.length > 0 && (
            <button type="button" className="sidebar-msg-mark-read" onClick={onMarkAllRead}>
              <CheckIcon size={14} />
              {t("sidebar.markAllRead")}
            </button>
          )}
          <button type="button" className="sidebar-msg-clear" onClick={onClearAll}>
            <TrashIcon size={14} />
            {t("sidebar.clearMessages")}
          </button>
        </div>
      )}
      {pending.length === 0 && read.length === 0 && (
        <div className="sidebar-msg-empty">{t("sidebar.messagesEmpty")}</div>
      )}
      {pending.map((message) => (
        <MessageRow
          key={message.id}
          message={message}
          onOpen={onOpen}
          onRemove={onRemove}
          available={sessionAvailable(message.sessionId)}
          unavailableHint={unavailableHint}
          removeLabel={removeLabel}
          timeLabel={relativeTime(message.createdAt, t)}
          live={describeLive?.(message.sessionId) ?? null}
        />
      ))}
      {read.length > 0 && (
        <>
          <button type="button" className="sidebar-msg-group" onClick={() => setShowRead((value) => !value)} aria-expanded={showRead}>
            <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ transform: showRead ? "rotate(90deg)" : "none", transition: "transform .15s" }}>
              <polyline points="3 2 7 5 3 8" />
            </svg>
            {t("sidebar.readMessages")} ({read.length})
          </button>
          {showRead && read.map((message) => (
            <MessageRow
              key={message.id}
              message={message}
              onOpen={onOpen}
              onRemove={onRemove}
              available={sessionAvailable(message.sessionId)}
              unavailableHint={unavailableHint}
              removeLabel={removeLabel}
              timeLabel={relativeTime(message.createdAt, t)}
              live={describeLive?.(message.sessionId) ?? null}
            />
          ))}
        </>
      )}
    </div>
  );
}
