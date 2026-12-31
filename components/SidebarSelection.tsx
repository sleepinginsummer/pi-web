import { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { SessionInfo } from "@/lib/types";
import type { TeamSummary } from "@/lib/team-types";
import { requestSessionDelete, type SessionDeleteMode } from "@/lib/session-delete-client";
import { withRequestDeadline } from "@/lib/request-deadline";

type Selection = {
  selected: ReadonlySet<string>;
  inherited: ReadonlySet<string>;
  toggle: (id: string) => void;
  locked: boolean;
};
// 浏览时提供进入多选的入口，进入后只提供当前勾选状态。
type StartSelection = (id: string) => void;
export const SidebarSelection = createContext<Selection | StartSelection | null>(null);
export function useSidebarSelection() {
  const value = useContext(SidebarSelection);
  return typeof value === "function" ? null : value;
}
export function useSelectionShortcut() {
  const start = useContext(SidebarSelection);
  return useCallback((event: React.MouseEvent, id: string) => {
    if (typeof start !== "function" || !(event.ctrlKey || event.shiftKey || event.metaKey)) return false;
    event.preventDefault();
    start(id);
    return true;
  }, [start]);
}

// 只沿子代理关系级联。普通 Fork 仍是独立会话，父项取消后保留此前手动勾选的子项。
export function selectionPlan(selected: ReadonlySet<string>, sessions: SessionInfo[]) {
  const children = new Map<string, string[]>();
  for (const { id, relation } of sessions) {
    if (relation?.kind !== "subagent") continue;
    const list = children.get(relation.parentSessionId) ?? [];
    list.push(id);
    children.set(relation.parentSessionId, list);
  }
  const inherited = new Set<string>();
  const queue = [...selected];
  for (const id of queue) {
    for (const child of children.get(id) ?? []) {
      if (inherited.has(child)) continue;
      inherited.add(child);
      if (!selected.has(child)) queue.push(child);
    }
  }
  const roots = [...selected].filter(id => !inherited.has(id));
  return { inherited, roots, children, count: queue.length };
}

type MemberTarget = { teamId: string; memberId: string; name: string; leader: boolean };
async function removeTarget(id: string, mode: SessionDeleteMode, member?: MemberTarget) {
  if (!member) return (await requestSessionDelete(id, mode))?.error;
  const url = `/api/teams/${encodeURIComponent(member.teamId)}/members/${encodeURIComponent(member.memberId)}`;
  return withRequestDeadline(45_000, async signal => {
    const response = await fetch(`${url}?${new URLSearchParams({ mode, sessionId: id })}`, { method: "DELETE", signal });
    if (response.ok) return;
    const data = await response.json().catch(() => null);
    return data?.error ?? `HTTP ${response.status}`;
  });
}

export function useSidebarBatch(view: string, sessions: SessionInfo[], teams: TeamSummary[],
  onResult: (removed: string[], error: string | null) => void) {
  const { t } = useI18n();
  const [batch, setBatch] = useState<{
    view: string; selected: Set<string>; bindings: Map<string, MemberTarget>;
  } | null>(null);
  const [mode, setMode] = useState<SessionDeleteMode | null>(null);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const close = () => { setBatch(null); setMode(null); };
  // 切视图时不能带着隐藏的选项继续删除。已提交的操作只处理确认时的快照。
  if (batch && batch.view !== view) close();
  const selected = batch?.selected;
  const plan = useMemo(() => selected && selectionPlan(selected, sessions), [selected, sessions]);
  const members = useMemo(() => {
    const map = new Map<string, MemberTarget>();
    for (const team of teams) for (const m of team.members) {
      map.set(m.sessionId, { teamId: team.id, memberId: m.id, name: m.name, leader: m.role === "leader" });
    }
    return map;
  }, [teams]);
  const start = useCallback((id?: string) => {
    if (busy) return;
    const member = id && members.get(id);
    setBatch({
      view,
      selected: new Set(id ? [id] : []),
      bindings: new Map(id && member ? [[id, member]] : []),
    });
  }, [busy, members, view]);
  if (!batch || !selected || !plan || batch.view !== view) return {
    selection: null, controls: null,
    toggleMode: start, busy,
  };
  const toggle = (id: string) => {
    if (mode || busy || plan.inherited.has(id)) return;
    setBatch(current => {
      if (!current) return null;
      const next = new Set(current.selected);
      const bindings = new Map(current.bindings);
      if (next.delete(id)) bindings.delete(id);
      else {
        next.add(id);
        const member = members.get(id);
        if (member) bindings.set(id, member);
      }
      return { view, selected: next, bindings };
    });
  };
  const selection = { selected, inherited: plan.inherited, toggle, locked: !!mode || busy };
  // 团队轮询可能在勾选后换绑。保留原成员身份，让服务端拒绝旧请求，绝不降级成普通删除。
  const memberFor = (id: string) => batch.bindings.get(id) ?? members.get(id);
  const targets = plan.roots.map(memberFor);
  const execute = async (action: SessionDeleteMode) => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    const removed = new Set<string>();
    const failures: string[] = [];
    try {
      // 串行提交，避免相邻记录的父链重写及同一团队换绑互相抢占。失败不自动重试。
      for (const id of plan.roots) {
        const member = memberFor(id);
        try {
          const error = await removeTarget(id, action, member);
          if (error != null) throw new Error(error);
          const queue = [id];
          for (const child of queue) {
            if (removed.has(child)) continue;
            removed.add(child);
            queue.push(...(plan.children.get(child) ?? []));
          }
        } catch (cause) {
          const name = member?.name || sessions.find(s => s.id === id)?.name || id;
          failures.push(`${name} · ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }
      const remaining = new Set([...selected].filter(id => !removed.has(id)));
      setBatch(current => current === batch && remaining.size ? { ...batch, selected: remaining } : null);
      setMode(null);
      onResult([...removed], failures.length ? t("sidebar.batchFailed", { count: failures.length, error: failures[0] }) : null);
    } finally {
      setBusy(false);
      submitting.current = false;
    }
  };
  const controls = <div className="sidebar-batch" aria-busy={busy}>
    <div className="sidebar-batch-actions">
      <span aria-live="polite">{t("sidebar.batchCount", { count: plan.count })}</span>
      {mode ? <button type="button" disabled={busy} data-danger={mode === "permanent"} onClick={() => void execute(mode)}>
        {t(mode === "archive" ? "sidebar.confirmArchive" : "sidebar.confirmDelete")}
      </button> : <>
        <button type="button" disabled={!plan.roots.length} onClick={() => setMode("archive")}>{t("sidebar.archive")}</button>
        <button type="button" disabled={!plan.roots.length} data-danger="true" onClick={() => setMode("permanent")}>{t("sidebar.delete")}</button>
      </>}
      <button type="button" disabled={busy} onClick={() => mode ? setMode(null) : close()}>{t("sidebar.cancel")}</button>
    </div>
    {mode && <div role="alert">
      {t(mode === "archive" ? "sidebar.archiveHint" : "sidebar.deletePermanentlyHint")}
      <div>{t("sidebar.batchCascade")}</div>
      {targets.some(m => m && !m.leader) && <div>{t("sidebar.batchMember")}</div>}
      {targets.some(m => m?.leader) && <div>{t("sidebar.batchLeader")}</div>}
    </div>}
  </div>;
  return { selection, controls, busy, toggleMode: close };
}
