"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { formatRelativeTime } from "@/lib/i18n/format";
import { canDeleteFamilyMember, countRunningSubagents, sideChatTitle } from "@/lib/session-family";
import { MAX_SESSION_STATS_IDS, type SessionUsageSummary } from "@/lib/session-stats";
import { formatActiveDuration, formatCompactCount, formatCostShort } from "@/lib/session-stats-format";
import type { SessionInfo, SubagentSessionStatus } from "@/lib/types";
import type { SubagentPreview } from "@/lib/subagent-progress-preview";
import styles from "./AgentMiniStrip.module.css";
import { Trash2, Wrench } from "lucide-react";
import { errorMessage } from "@/lib/errors";

interface Props {
  rootSession: SessionInfo;
  subagents: SessionInfo[];
  selectedSessionId: string;
  runningSessionIds: ReadonlySet<string>;
  onSelectSession: (session: SessionInfo) => void;
  /** Subagents with a viewer tab in the open right panel. */
  openSubagentTabIds: ReadonlySet<string>;
  /** Opens a subagent's read-only viewer tab in the right panel (the `Agent` card's button), or closes it when open. */
  onToggleSubagentTab: (sessionId: string, label: string, side?: boolean) => void;
  /** Forks the main agent into a side chat and opens its tab; answers the refusal to show, or null. */
  onNewSideChat: () => Promise<string | null>;
  /** 归档侧聊或已结束的子代理，同时关闭它的标签。 */
  onDeleteSideChat: (sessionId: string) => Promise<string | null>;
}

const STATS_POLL_MS = 3000;

/**
 * Every id's usage, read in batches the stats route accepts (#1728): a family
 * past MAX_SESSION_STATS_IDS sent in one request got a 400 and every row lost
 * its numbers. Batches go one after another; null when any of them fails, so
 * rows keep their last numbers rather than half the family dropping out.
 */
export async function fetchAgentUsage(
  ids: readonly string[],
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<Record<string, SessionUsageSummary> | null> {
  const stats: Record<string, SessionUsageSummary> = {};
  for (let start = 0; start < ids.length; start += MAX_SESSION_STATS_IDS) {
    const res = await fetchImpl("/api/sessions/stats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: ids.slice(start, start + MAX_SESSION_STATS_IDS) }),
      signal,
      cache: "no-store",
    });
    if (!res.ok) return null;
    const data = await res.json() as { stats?: Record<string, SessionUsageSummary> };
    if (!data.stats) return null;
    Object.assign(stats, data.stats);
  }
  return stats;
}

export function runningAgentPairs(members: readonly SessionInfo[], running: ReadonlySet<string>) {
  return members.flatMap(({ id, relation }) => relation?.kind === "subagent" && running.has(id)
    ? [[id, relation.parentSessionId] as const] : []);
}

export async function fetchAgentProgress(pairs: readonly (readonly [string, string])[], signal: AbortSignal) {
  const progress: Record<string, SubagentPreview> = {};
  for (let start = 0; start < pairs.length; start += MAX_SESSION_STATS_IDS) {
    const response = await fetch("/api/subagents/progress", {
      method: "POST", signal, cache: "no-store", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(pairs.slice(start, start + MAX_SESSION_STATS_IDS)),
    });
    if (!response.ok) throw new Error(`Progress HTTP ${response.status}`);
    Object.assign(progress, (await response.json()).progress);
  }
  return progress;
}

// The switcher and strip are mutually exclusive. Only the switcher requests family usage.
export function useAgentPoll(members: readonly SessionInfo[], running: ReadonlySet<string>, ids: readonly string[] = []) {
  const [usage, setUsage] = useState<Record<string, SessionUsageSummary>>({});
  const [preview, setPreview] = useState<{ key: string; data: Record<string, SubagentPreview> }>();
  const idsKey = ids.join(",");
  const runningKey = ids.filter((id) => running.has(id)).join(",");
  const pairsKey = JSON.stringify(runningAgentPairs(members, running));
  useEffect(() => {
    const requested = idsKey ? idsKey.split(",") : [];
    const pairs = JSON.parse(pairsKey) as [string, string][];
    if (!requested.length && !pairs.length) return;
    const controller = new AbortController();
    let inFlight = false;
    const load = async () => {
      if (inFlight || document.visibilityState !== "visible") return;
      inFlight = true;
      // A stats failure must not hide live progress, or vice versa.
      await Promise.allSettled([
        requested.length && fetchAgentUsage(requested, controller.signal).then((stats) => {
          if (!controller.signal.aborted && stats) setUsage(stats);
        }),
        pairs.length && fetchAgentProgress(pairs, controller.signal).then((data) => {
          if (!controller.signal.aborted) setPreview({ key: pairsKey, data });
        }),
      ]);
      inFlight = false;
    };
    void load();
    const timer = runningKey || pairs.length ? setInterval(load, STATS_POLL_MS) : undefined;
    document.addEventListener("visibilitychange", load);
    return () => {
      document.removeEventListener("visibilitychange", load);
      clearInterval(timer);
      controller.abort();
    };
  }, [idsKey, runningKey, pairsKey]);
  return { usage, progress: preview?.key === pairsKey ? preview.data : {} };
}

export function progressLabel(progress: SubagentPreview, toolLabel: string) {
  return [progress.tools.join(", "), `${toolLabel} ${progress.calls}`, progress.text].filter(Boolean).join(" · ");
}

export function AgentProgress({ progress }: { progress: SubagentPreview }) {
  const { t } = useI18n();
  const label = t("session.toolCalls");
  return (
    <span className={styles.progress} title={progressLabel(progress, label)}>
      <span className={styles.count} aria-label={`${label} ${progress.calls}`}><Wrench size={11} aria-hidden="true" />{progress.calls}</span>
      {progress.tools.length > 0 && <span className={styles.tools}>{progress.tools.join(", ")}</span>}
      {progress.text && <span className={styles.reply} dir="auto">{progress.text}</span>}
    </span>
  );
}

function usageTooltip(usage: SessionUsageSummary, t: (key: string) => string, locale: string): string {
  const { tokens } = usage;
  return [
    `${t("session.totalActive")}: ${formatActiveDuration(usage.totalActiveMs)}`,
    `${t("session.input")}: ${tokens.input.toLocaleString(locale)}`,
    `${t("session.output")}: ${tokens.output.toLocaleString(locale)}`,
    ...(tokens.cacheRead > 0 ? [`${t("session.cacheRead")}: ${tokens.cacheRead.toLocaleString(locale)}`] : []),
    ...(tokens.cacheWrite > 0 ? [`${t("session.cacheWrite")}: ${tokens.cacheWrite.toLocaleString(locale)}`] : []),
    `${t("session.total")}: ${tokens.total.toLocaleString(locale)}`,
    ...(usage.cost > 0 ? [`${t("session.cost")}: $${usage.cost.toFixed(4)}`] : []),
    `${t("session.toolCalls")}: ${usage.toolCalls.toLocaleString(locale)}`,
  ].join("\n");
}

function UsageLine({ usage, style }: { usage: SessionUsageSummary; style?: React.CSSProperties }) {
  const { locale, t } = useI18n();
  const cost = formatCostShort(usage.cost);
  return (
    <span
      title={usageTooltip(usage, t, locale)}
      style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, color: "var(--text-dim)", fontSize: 11, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", ...style }}
    >
      {usage.totalActiveMs > 0 && (
        <span style={{ display: "flex", alignItems: "center", gap: 3 }}>
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" />
          </svg>
          {formatActiveDuration(usage.totalActiveMs)}
        </span>
      )}
      {usage.tokens.total > 0 && (
        <span>{t("agentSwitcher.tokens", { count: formatCompactCount(usage.tokens.total) })}</span>
      )}
      {cost && <span style={{ color: "var(--text-muted)" }}>{cost}</span>}
    </span>
  );
}

function hasUsage(usage: SessionUsageSummary | undefined): usage is SessionUsageSummary {
  return Boolean(usage && (usage.tokens.total > 0 || usage.totalActiveMs > 0));
}

export function sessionTitle(session: SessionInfo): string {
  return session.name || session.firstMessage || session.id.slice(0, 12);
}

/**
 * A subagent row's first line: the session's name, which a spawn sets to the task's description
 * and a resume with a new description renames (#1735), else that first description.
 */
export function subagentTitle(session: SessionInfo): string {
  const relation = session.relation?.kind === "subagent" ? session.relation : null;
  return session.name || relation?.description || sessionTitle(session);
}

/** A row's icon: a person for the main agent, a bubble for a side chat, a robot for a subagent. */
export function AgentKindIcon({ kind, size }: { kind: "main" | "side" | "subagent"; size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {kind === "main" ? (
        <><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></>
      ) : kind === "side" ? (
        <path d="M21 12a8 8 0 0 1-8 8H5.5a2 2 0 0 1-1.4-3.4A8 8 0 1 1 21 12z" />
      ) : (
        <><rect x="5" y="7" width="14" height="11" rx="2" /><path d="M9 11h.01M15 11h.01M9 15h6M12 7V4M10 4h4" /></>
      )}
    </svg>
  );
}


export function statusColor(status: SubagentSessionStatus): string {
  if (status === "running" || status === "starting") return "var(--accent)";
  if (status === "completed") return "#16a34a";
  if (status === "failed") return "#dc2626";
  if (status === "aborted") return "#d97706";
  return "var(--text-dim)";
}

const CONFIRM_BUTTON = { height: 30, padding: "0 9px", borderRadius: 6, fontSize: 12, flexShrink: 0, whiteSpace: "nowrap" } as const;

function DeleteConfirm({
  label,
  deleteLabel,
  cancelLabel,
  onConfirm,
  onCancel,
}: {
  label: string;
  deleteLabel: string;
  cancelLabel: string;
  onConfirm: (event: React.MouseEvent) => void;
  onCancel: (event: React.MouseEvent) => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);

  // Opened from a menu, focus has nowhere to be (the menu and the row's ⋯ are
  // gone): put it on the safe choice so the keyboard can answer.
  useEffect(() => {
    const active = document.activeElement;
    if (!active || active === document.body) cancelRef.current?.focus();
  }, []);

  return (
    <>
      <span title={label} style={{ flex: 1, minWidth: 0, fontSize: 12, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
      <button type="button" onClick={onConfirm} style={{ ...CONFIRM_BUTTON, display: "inline-flex", alignItems: "center", gap: 4, background: "#ef4444", border: "none", color: "#fff", fontWeight: 600 }}>
        <Trash2 size={12} aria-hidden="true" />
        {deleteLabel}
      </button>
      <button ref={cancelRef} type="button" onClick={onCancel} style={{ ...CONFIRM_BUTTON, background: "var(--bg)", border: "1px solid var(--border)", color: "var(--text-muted)", fontWeight: 500 }}>
        {cancelLabel}
      </button>
    </>
  );
}

export function StatusIcon({ status }: { status: SubagentSessionStatus }) {
  if (status === "running" || status === "starting") {
    return (
      <svg className="animate-spin" width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2" opacity="0.25" />
        <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      </svg>
    );
  }
  if (status === "failed") {
    return (
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
        <circle cx="12" cy="12" r="9" /><path d="m9 9 6 6M15 9l-6 6" />
      </svg>
    );
  }
  if (status === "aborted" || status === "interrupted") {
    return (
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
        <circle cx="12" cy="12" r="9" /><path d="M9 9h6v6H9z" />
      </svg>
    );
  }
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" /><path d="m8 12 3 3 5-6" />
    </svg>
  );
}

function AgentRow({
  session,
  main,
  sideTitle,
  selected,
  running,
  usage,
  progress,
  onSelect,
  tabShown,
  onToggleTab,
  onNewSideChat,
  newSideChatPending,
  onDelete,
  confirming,
  deleting,
  onDeleteConfirm,
  onDeleteCancel,
}: {
  session: SessionInfo;
  main?: boolean;
  sideTitle?: string;
  selected: boolean;
  running: boolean;
  usage?: SessionUsageSummary;
  progress?: SubagentPreview;
  onSelect: () => void;
  tabShown?: boolean;
  onToggleTab?: () => void;
  onNewSideChat?: () => void;
  newSideChatPending?: boolean;
  onDelete?: () => void;
  confirming?: boolean;
  deleting?: boolean;
  onDeleteConfirm?: () => void;
  onDeleteCancel?: () => void;
}) {
  const { locale, t } = useI18n();
  const relation = session.relation?.kind === "subagent" ? session.relation : null;
  const side = session.relation?.kind === "side";
  const status: SubagentSessionStatus = running ? "running" : relation?.status ?? "completed";
  const primary = main ? t("agentSwitcher.main") : side ? sideTitle ?? t("agentSwitcher.sideChat") : subagentTitle(session);
  const profile = side ? t("agentSwitcher.sideChat") : relation?.profile ?? t("agentSwitcher.subagent");
  const modelId = usage?.model?.modelId;
  const thinkingLevel = usage?.thinkingLevel && usage.thinkingLevel !== "off" ? usage.thinkingLevel : undefined;
  // Every side chat has the same name: when it last ran tells two rows apart.
  const secondary = main ? sessionTitle(session) : side ? formatRelativeTime(session.modified, locale) : profile;
  const secondaryTitle = main ? secondary : [
    profile,
    usage?.model ? `${usage.model.provider}/${usage.model.modelId}` : undefined,
    thinkingLevel,
    formatRelativeTime(session.modified, locale),
  ].filter(Boolean).join(" · ");
  const rowRef = useRef<HTMLDivElement>(null);
  // The row's height when Delete was clicked: a usage line makes it taller
  // than 56px, and the confirmation in its place keeps the list still.
  const [confirmHeight, setConfirmHeight] = useState<number>();

  if (deleting) {
    return (
      <div role="status" style={{ height: confirmHeight, minHeight: 56, padding: "7px 12px", display: "flex", alignItems: "center", fontSize: 12 }}>
        {t("sidebar.archivingSession")} {primary}
      </div>
    );
  }
  if (confirming && onDeleteConfirm && onDeleteCancel) {
    return (
      // The sidebar's confirmation, in a row as tall as the one it replaces.
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 5,
          height: confirmHeight,
          minHeight: 56,
          padding: "7px 12px",
          borderBottom: "1px solid var(--border)",
          background: "rgba(239, 68, 68, 0.06)",
          boxShadow: "inset 0 0 0 1px rgba(239, 68, 68, 0.35)",
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          onDeleteCancel();
        }}
      >
        <DeleteConfirm
          label={t("sidebar.confirmArchivePrompt")}
          deleteLabel={t("sidebar.confirmArchive")}
          cancelLabel={t("sidebar.cancel")}
          onConfirm={onDeleteConfirm}
          onCancel={onDeleteCancel}
        />
      </div>
    );
  }

  return (
    <div
      ref={rowRef}
      style={{
        display: "flex",
        borderBottom: "1px solid var(--border)",
        borderLeft: selected ? "2px solid var(--accent)" : "2px solid transparent",
        background: selected ? "var(--bg-selected)" : "transparent",
      }}
    >
      <button
        type="button"
        role="option"
        aria-selected={selected}
        onClick={onSelect}
        className={selected ? "bg-transparent" : "bg-transparent hover:bg-bg-hover"}
        style={{
          flex: 1,
          minWidth: 0,
          minHeight: 56,
          display: "grid",
          gridTemplateColumns: "28px minmax(0, 1fr) auto",
          alignItems: "center",
          gap: 9,
          padding: "7px 12px",
          border: "none",
          color: "var(--text)",
          cursor: "pointer",
          textAlign: "left",
        }}
      >
        <span style={{ width: 28, height: 28, display: "grid", placeItems: "center", color: main ? "var(--text-muted)" : "var(--accent)" }}>
          <AgentKindIcon kind={main ? "main" : side ? "side" : "subagent"} size={17} />
        </span>
        <span style={{ minWidth: 0 }}>
          <span style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 12, fontWeight: selected ? 600 : 500 }} title={primary}>
            {primary}
          </span>
          <span style={{ display: "flex", alignItems: "baseline", gap: 4, marginTop: 2, minWidth: 0, whiteSpace: "nowrap", color: "var(--text-dim)", fontSize: 11 }} title={secondaryTitle}>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", flexShrink: modelId && !main ? 0 : 1, maxWidth: modelId && !main ? "40%" : undefined }}>{secondary}</span>
            {!main && modelId && <>
              <span aria-hidden="true">·</span>
              <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{modelId}</span>
            </>}
            {!main && thinkingLevel && <span style={{ flexShrink: 0 }}>· {thinkingLevel}</span>}
          </span>
          {running && progress && <AgentProgress progress={progress} />}
          {hasUsage(usage) && <UsageLine usage={usage} style={{ marginTop: 3 }} />}
        </span>
        <span style={{ display: "flex", alignItems: "center", gap: 6, color: (main || side) && !running ? "var(--text-dim)" : statusColor(status), fontSize: 11, whiteSpace: "nowrap" }}>
          {(main || side) && !running ? (
            selected ? t("agentSwitcher.current") : null
          ) : (
            <>
              <StatusIcon status={status} />
              <span>{t(`agentSwitcher.status.${status}`)}</span>
            </>
          )}
        </span>
      </button>
      {onNewSideChat && (
        <RowSideButton title={t("sideChat.new")} disabled={newSideChatPending} onClick={onNewSideChat}>
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M21 12a8 8 0 0 1-8 8H5.5a2 2 0 0 1-1.4-3.4A8 8 0 1 1 21 12z" /><path d="M13 8.5v7M9.5 12h7" />
          </svg>
        </RowSideButton>
      )}
      {onToggleTab && (
        // Greyed, not gone: the row open in the main chat has no tab (one session, one chat),
        // and the rows keep their layout.
        <RowSideButton
          title={selected ? t("agentSwitcher.openInMainChat") : t(tabShown ? (side ? "sideChat.closeTab" : "subagent.closeTab") : side ? "sideChat.openTab" : "subagent.openTab")}
          pressed={tabShown}
          disabled={selected}
          onClick={onToggleTab}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="3" y="4" width="18" height="16" rx="2" /><path d="M15 4v16" />
            {tabShown && <path d="M15 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4z" fill="currentColor" />}
          </svg>
        </RowSideButton>
      )}
      {onDelete && (
        <RowSideButton
          title={t("sidebar.archive")}
          danger
          onClick={() => {
            setConfirmHeight(rowRef.current?.offsetHeight);
            onDelete();
          }}
        >
          <Trash2 size={14} aria-hidden="true" />
        </RowSideButton>
      )}
    </div>
  );
}

function RowSideButton({ title, pressed, danger, disabled, onClick, children }: {
  title: string;
  pressed?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  const state = disabled
    ? "cursor-not-allowed text-text-dim opacity-40"
    : danger
      ? "cursor-pointer text-text-muted hover:bg-[rgba(239,68,68,0.08)] hover:text-[#ef4444] focus-visible:bg-[rgba(239,68,68,0.08)] focus-visible:text-[#ef4444]"
      : pressed
        ? "cursor-pointer text-accent hover:bg-bg-hover"
        : "cursor-pointer text-text-muted hover:bg-bg-hover hover:text-text";
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={title}
      aria-pressed={pressed}
      disabled={disabled}
      className={`bg-transparent ${state}`}
      style={{ width: 36, display: "grid", placeItems: "center", border: "none", borderLeft: "1px solid var(--border)", flexShrink: 0 }}
    >
      {children}
    </button>
  );
}

export function AgentSessionPanel({ rootSession, subagents, selectedSessionId, runningSessionIds, onSelectSession, openSubagentTabIds, onToggleSubagentTab, onNewSideChat, onDeleteSideChat }: Props) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [newSideChatPending, setNewSideChatPending] = useState(false);
  const [newSideChatError, setNewSideChatError] = useState<string | null>(null);
  const [confirmDeleteSideChatId, setConfirmDeleteSideChatId] = useState<string | null>(null);
  const [deleteSideChatError, setDeleteSideChatError] = useState<string | null>(null);
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(() => new Set());
  // 恢复运行时撤销之前的确认，避免下次结束时自动出现旧确认框。
  if (confirmDeleteSideChatId) {
    const target = subagents.find((item) => item.id === confirmDeleteSideChatId);
    if (!target || !canDeleteFamilyMember(target, runningSessionIds)) setConfirmDeleteSideChatId(null);
  }
  const handleNewSideChat = async () => {
    setNewSideChatPending(true);
    setNewSideChatError(null);
    try {
      setNewSideChatError(await onNewSideChat());
    } catch (error) {
      setNewSideChatError(errorMessage(error));
    } finally {
      setNewSideChatPending(false);
    }
  };
  const handleDeleteSideChat = async (sessionId: string) => {
    setConfirmDeleteSideChatId(null);
    setDeleteSideChatError(null);
    setNewSideChatError(null);
    setDeletingIds((current) => new Set(current).add(sessionId));
    try {
      const error = await onDeleteSideChat(sessionId);
      if (error) setDeleteSideChatError(t("sidebar.archiveFailed", { error }));
    } catch (error) {
      console.error("未收到会话归档结果", { sessionId, error });
      setDeleteSideChatError(t("sidebar.deleteUnconfirmed"));
    } finally {
      setDeletingIds((current) => {
        const next = new Set(current);
        next.delete(sessionId);
        return next;
      });
    }
  };
  const sortedSubagents = useMemo(() => [...subagents].sort((a, b) => {
    const aRunning = runningSessionIds.has(a.id);
    const bRunning = runningSessionIds.has(b.id);
    if (aRunning !== bRunning) return aRunning ? -1 : 1;
    return b.modified.localeCompare(a.modified);
  }), [runningSessionIds, subagents]);
  const normalizedQuery = query.trim().toLowerCase();
  const visibleSubagents = normalizedQuery
    ? sortedSubagents.filter((session) => {
        const relation = session.relation?.kind === "subagent" ? session.relation : null;
        const sideLabel = session.relation?.kind === "side" ? t("agentSwitcher.sideChat") : null;
        return [relation?.description, relation?.profile, sideLabel, session.name, session.firstMessage]
          .some((value) => value?.toLowerCase().includes(normalizedQuery));
      })
    : sortedSubagents;
  const runningCount = countRunningSubagents(subagents, runningSessionIds);
  const familyIds = useMemo(() => [rootSession.id, ...subagents.map((session) => session.id)], [rootSession.id, subagents]);
  const { usage, progress } = useAgentPoll(subagents, runningSessionIds, familyIds);
  const familyUsage = useMemo(() => {
    const listed = familyIds.map((id) => usage[id]).filter(hasUsage);
    if (listed.length === 0) return null;
    const total: SessionUsageSummary = {
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      cost: 0,
      toolCalls: 0,
      totalActiveMs: 0,
    };
    for (const item of listed) {
      total.tokens.input += item.tokens.input;
      total.tokens.output += item.tokens.output;
      total.tokens.cacheRead += item.tokens.cacheRead;
      total.tokens.cacheWrite += item.tokens.cacheWrite;
      total.tokens.total += item.tokens.total;
      total.cost += item.cost;
      total.toolCalls += item.toolCalls;
      total.totalActiveMs += item.totalActiveMs;
    }
    return total;
  }, [familyIds, usage]);

  return (
    <div
      role="listbox"
      aria-label={t("agentSwitcher.title")}
      style={{
        background: "var(--bg-panel)",
        // No left border: the panel starts at the chat column's left edge, where the sidebar's
        // own right border already runs, as the full-width top panels have only a bottom line.
        borderRight: "1px solid var(--border)",
        borderBottom: "1px solid var(--border)",
        borderRadius: "0 0 6px 0",
        boxShadow: "0 10px 28px rgba(0,0,0,0.10)",
        overflow: "hidden",
      }}
    >
      <div>
        <div style={{ minHeight: 44, display: "flex", alignItems: "center", gap: 8, padding: "7px 12px", borderBottom: "1px solid var(--border)" }}>
          <strong style={{ fontSize: 12, fontWeight: 600 }}>{t("agentSwitcher.title")}</strong>
          {subagents.length > 0 && (
            <span style={{ color: "var(--text-dim)", fontSize: 11 }}>
              {subagents.length === 1
                ? t("agentSwitcher.countOne", { count: subagents.length })
                : t("agentSwitcher.count", { count: subagents.length })}
            </span>
          )}
          <span style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
            {familyUsage && (
              <span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, overflow: "hidden" }}>
                <span style={{ color: "var(--text-dim)", fontSize: 11, whiteSpace: "nowrap" }} title={t("agentSwitcher.totalUsageHint")}>{t("agentSwitcher.totalUsage")}</span>
                <UsageLine usage={familyUsage} />
              </span>
            )}
            {runningCount > 0 && (
              <span style={{ color: "var(--accent)", fontSize: 11, whiteSpace: "nowrap" }}>
                {t("agentSwitcher.runningCount", { count: runningCount })}
              </span>
            )}
          </span>
        </div>
        {subagents.length > 8 && (
          <div style={{ padding: 8, borderBottom: "1px solid var(--border)" }}>
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("agentSwitcher.search")}
              aria-label={t("agentSwitcher.search")}
              style={{
                width: "100%", height: 32, padding: "0 10px",
                border: "1px solid var(--border)", borderRadius: 6,
                background: "var(--bg)", color: "var(--text)", fontSize: 12, outline: "none",
              }}
            />
          </div>
        )}
        <div style={{ maxHeight: "min(58dvh, 480px)", overflowY: "auto" }}>
          <AgentRow
            session={rootSession}
            main
            selected={rootSession.id === selectedSessionId}
            running={runningSessionIds.has(rootSession.id)}
            usage={usage[rootSession.id]}
            onSelect={() => onSelectSession(rootSession)}
            onNewSideChat={handleNewSideChat}
            newSideChatPending={newSideChatPending}
          />
          {(newSideChatError || deleteSideChatError) && (
            <div role="alert" style={{ padding: "6px 12px", borderBottom: "1px solid var(--border)", color: "#dc2626", fontSize: 12, overflowWrap: "anywhere" }}>
              {newSideChatError ?? deleteSideChatError}
            </div>
          )}
          {visibleSubagents.map((session) => (
            <AgentRow
              key={session.id}
              session={session}
              sideTitle={session.relation?.kind === "side" ? sideChatTitle(session, t("agentSwitcher.sideChat"), subagents) : undefined}
              selected={session.id === selectedSessionId}
              running={runningSessionIds.has(session.id)}
              usage={usage[session.id]}
              progress={progress[session.id]}
              onSelect={() => onSelectSession(session)}
              tabShown={openSubagentTabIds.has(session.id)}
              onToggleTab={() => {
                const relation = session.relation?.kind === "subagent" ? session.relation : null;
                if (session.relation?.kind === "side") {
                  onToggleSubagentTab(session.id, t("sideChat.title"), true);
                  return;
                }
                onToggleSubagentTab(session.id, session.name || relation?.description || relation?.profile || sessionTitle(session));
              }}
              onDelete={canDeleteFamilyMember(session, runningSessionIds) ? () => setConfirmDeleteSideChatId(session.id) : undefined}
              confirming={confirmDeleteSideChatId === session.id}
              deleting={deletingIds.has(session.id)}
              onDeleteConfirm={() => { void handleDeleteSideChat(session.id); }}
              onDeleteCancel={() => setConfirmDeleteSideChatId(null)}
            />
          ))}
          {subagents.length > 0 && visibleSubagents.length === 0 && (
            <div style={{ padding: "22px 12px", color: "var(--text-dim)", fontSize: 12, textAlign: "center" }}>
              {t("agentSwitcher.noMatches")}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
