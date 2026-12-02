"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  orderProjectsByPreference,
  orderTopPinnedProjects,
  reconcileSessionPreferenceOrder,
  rebaseSidebarPreferenceAction,
  reduceSidebarPreferences,
  type SessionPinColor,
  type SidebarPreferenceAction,
  type SidebarPreferences,
} from "@/lib/sidebar-preference-state";
import { pinnedProjectIdentity } from "@/lib/project-groups";
import {
  clearLegacySidebarPreferences,
  fetchSidebarPreferences,
  initialSidebarPreferences,
  patchSidebarPreferences,
  patchSidebarPreferencesWithRetry,
  readLegacySidebarPreferences,
} from "@/lib/sidebar-preferences-client";
import type { SessionInfo } from "@/lib/types";

/** 侧边栏排序与 Pin 的唯一 React 同步边界。 */
export function useSidebarPreferences(sessions: SessionInfo[], sessionsReady: boolean) {
  const [preferences, setPreferences] = useState<SidebarPreferences>(initialSidebarPreferences);
  const [initialized, setInitialized] = useState(false);
  const preferencesRef = useRef(preferences);
  const revisionRef = useRef(preferences.revision);
  const confirmedTopPinnedIdsRef = useRef(preferences.topPinnedSessionIds);
  const operationChainRef = useRef(Promise.resolve());
  const latestOperationRef = useRef(0);
  const previousSessionIdsRef = useRef<Set<string> | null>(null);
  const previousSessionProjectsRef = useRef<Map<string, string>>(new Map());

  const commitSnapshot = useCallback((snapshot: SidebarPreferences) => {
    preferencesRef.current = snapshot;
    revisionRef.current = snapshot.revision;
    confirmedTopPinnedIdsRef.current = snapshot.topPinnedSessionIds;
    setPreferences(snapshot);
  }, []);

  const refresh = useCallback(async () => {
    try {
      commitSnapshot(await fetchSidebarPreferences());
    } catch (error) {
      console.error("加载侧边栏偏好失败", error);
    }
  }, [commitSnapshot]);

  useEffect(() => {
    let cancelled = false;
    const loadAndMigrate = async () => {
      try {
        let snapshot = await fetchSidebarPreferences();
        if (cancelled) return;
        commitSnapshot(snapshot);

        const legacy = readLegacySidebarPreferences();
        const hasLegacy = legacy.sessionOrder.length > 0 || legacy.pinnedSessionIds.length > 0;
        if (!snapshot.legacyMigrationCompleted && hasLegacy) {
          const action: SidebarPreferenceAction = { type: "merge_legacy", ...legacy };
          let result = await patchSidebarPreferences(snapshot.revision, action);
          if (result.conflict && !result.preferences.legacyMigrationCompleted) {
            result = await patchSidebarPreferences(result.preferences.revision, action);
          }
          snapshot = result.preferences;
          if (cancelled) return;
          commitSnapshot(snapshot);
        }
        if (snapshot.legacyMigrationCompleted) clearLegacySidebarPreferences();
        if (!cancelled) setInitialized(true);
      } catch (error) {
        if (!cancelled) console.error("初始化侧边栏偏好失败", error);
      }
    };
    operationChainRef.current = operationChainRef.current.then(loadAndMigrate);
    return () => { cancelled = true; };
  }, [commitSnapshot]);

  useEffect(() => {
    const refreshAfterWrites = () => {
      if (document.visibilityState !== "visible") return;
      operationChainRef.current = operationChainRef.current.then(refresh);
    };
    window.addEventListener("focus", refreshAfterWrites);
    document.addEventListener("visibilitychange", refreshAfterWrites);
    return () => {
      window.removeEventListener("focus", refreshAfterWrites);
      document.removeEventListener("visibilitychange", refreshAfterWrites);
    };
  }, [refresh]);

  const enqueue = useCallback((action: SidebarPreferenceAction) => {
    const topPinnedBaseline = preferencesRef.current.topPinnedSessionIds;
    const optimistic = reduceSidebarPreferences(preferencesRef.current, action, false);
    if (optimistic === preferencesRef.current) return;
    const sequence = latestOperationRef.current + 1;
    latestOperationRef.current = sequence;
    preferencesRef.current = optimistic;
    setPreferences(optimistic);

    operationChainRef.current = operationChainRef.current.then(async () => {
      try {
        // 乐观状态含有后续排队操作，不能用于验证清理条件；这里只比较服务端已确认的置顶列表。
        // 前序请求可能已通过冲突重试读到远端新增项，后续请求即使用最新 revision，也不能沿用旧清理判断。
        const confirmedIds = confirmedTopPinnedIdsRef.current;
        const hasProjectCleanup = (action.type === "set_session_top_pinned" && action.removeProjectId)
          || (action.type === "remove_sessions" && action.removedTopPinnedProjectIds);
        const baselineChanged = topPinnedBaseline.length !== confirmedIds.length
          || topPinnedBaseline.some((id, index) => id !== confirmedIds[index]);
        const pendingAction = hasProjectCleanup && baselineChanged
          ? rebaseSidebarPreferenceAction(preferencesRef.current, action)
          : action;
        const result = await patchSidebarPreferencesWithRetry(revisionRef.current, pendingAction);
        revisionRef.current = result.preferences.revision;
        confirmedTopPinnedIdsRef.current = result.preferences.topPinnedSessionIds;
        if (result.conflict || sequence === latestOperationRef.current) {
          commitSnapshot(result.preferences);
        } else {
          preferencesRef.current = { ...preferencesRef.current, revision: result.preferences.revision };
        }
      } catch (error) {
        console.error("更新侧边栏偏好失败", error);
        if (sequence === latestOperationRef.current) await refresh();
      }
    });
  }, [commitSnapshot, refresh]);

  useEffect(() => {
    if (!initialized || !sessionsReady) return;
    const current = new Set(sessions.map((session) => session.id));
    const currentProjects = new Map<string, string>();
    for (const session of sessions) {
      const identity = pinnedProjectIdentity(session);
      if (identity) currentProjects.set(session.id, identity);
    }
    const previous = previousSessionIdsRef.current;
    const previousProjects = previousSessionProjectsRef.current;
    previousSessionIdsRef.current = current;
    previousSessionProjectsRef.current = currentProjects;
    if (!previous) return;
    const removed = [...previous].filter((id) => !current.has(id));
    if (removed.length === 0) return;

    const removedSet = new Set(removed);
    const affectedProjects = new Set<string>();
    const remainingTopPinnedIds: string[] = [];
    for (const id of preferencesRef.current.topPinnedSessionIds) {
      if (removedSet.has(id)) {
        const projectId = previousProjects.get(id);
        if (projectId) affectedProjects.add(projectId);
      } else {
        remainingTopPinnedIds.push(id);
      }
    }
    let removedTopPinnedProjectIds: string[] | undefined;
    // 只有当所有剩余置顶会话都能在本页会话列表里解析到项目时，才可安全确认某项目已被删空。
    if (affectedProjects.size > 0 && remainingTopPinnedIds.every((id) => currentProjects.has(id))) {
      const remainingProjects = new Set(remainingTopPinnedIds.map((id) => currentProjects.get(id)!));
      const emptied = [...affectedProjects].filter((projectId) => !remainingProjects.has(projectId));
      if (emptied.length > 0) removedTopPinnedProjectIds = emptied;
    }
    enqueue({
      type: "remove_sessions",
      ids: removed,
      ...(removedTopPinnedProjectIds ? { removedTopPinnedProjectIds } : {}),
    });
  }, [enqueue, initialized, sessions, sessionsReady]);

  const sessionOrder = useMemo(
    () => reconcileSessionPreferenceOrder(sessions, preferences.sessionOrder),
    [preferences.sessionOrder, sessions],
  );
  const pinnedSessionIds = useMemo(() => {
    const existing = new Set(sessions.map((session) => session.id));
    return new Set(preferences.pinnedSessionIds.filter((id) => existing.has(id)));
  }, [preferences.pinnedSessionIds, sessions]);
  const topPinnedSessionIds = useMemo(() => {
    const existing = new Set(sessions.map((session) => session.id));
    return preferences.topPinnedSessionIds.filter((id) => existing.has(id));
  }, [preferences.topPinnedSessionIds, sessions]);
  const topPinnedSessionIdSet = useMemo(() => new Set(topPinnedSessionIds), [topPinnedSessionIds]);

  const sessionById = useMemo(() => new Map(sessions.map((session) => [session.id, session])), [sessions]);

  /** 按当前置顶会话首次出现顺序提取出的活跃项目组；用于在初始化或删空项目后锁定/清理 topPinnedProjectOrder。 */
  const activeTopPinnedProjects = useMemo(() => {
    const projectIds: string[] = [];
    const seen = new Set<string>();
    for (const sessionId of topPinnedSessionIds) {
      const session = sessionById.get(sessionId);
      if (!session) continue;
      const identity = pinnedProjectIdentity(session);
      if (!identity || seen.has(identity)) continue;
      seen.add(identity);
      projectIds.push(identity);
    }
    return projectIds;
  }, [sessionById, topPinnedSessionIds]);

  useEffect(() => {
    if (!initialized || !sessionsReady) return;
    // 只有当活跃置顶项目集合或旧数据缺失的组序需要补齐/清理时才会产生实际写入；幂等无多余请求。
    enqueue({ type: "sync_top_pinned_projects", projectIds: activeTopPinnedProjects });
  }, [activeTopPinnedProjects, enqueue, initialized, sessionsReady]);

  const sessionPinColors = useMemo(
    () => new Map(Object.entries(preferences.sessionPinColors)),
    [preferences.sessionPinColors],
  );

  const moveSession = useCallback((source: string, target: string) => {
    enqueue({ type: "move_session", source, target, visibleIds: sessionOrder });
  }, [enqueue, sessionOrder]);

  const toggleSessionPinned = useCallback((sessionId: string) => {
    enqueue({ type: "set_session_pinned", sessionId, pinned: !pinnedSessionIds.has(sessionId) });
  }, [enqueue, pinnedSessionIds]);

  /** 仅当所有剩余置顶会话在本页均可解析且都不属于目标项目时，才随取消置顶一并清理项目组序。 */
  const resolveEmptiedTopPinnedProject = useCallback((unpinnedSessionId: string): string | undefined => {
    const session = sessionById.get(unpinnedSessionId);
    const projectId = session ? pinnedProjectIdentity(session) : "";
    if (!projectId) return undefined;
    const remainingIds = preferencesRef.current.topPinnedSessionIds.filter((id) => id !== unpinnedSessionId);
    for (const id of remainingIds) {
      const other = sessionById.get(id);
      if (!other) return undefined;
      if (pinnedProjectIdentity(other) === projectId) return undefined;
    }
    return projectId;
  }, [sessionById]);

  const toggleSessionTopPinned = useCallback((sessionId: string) => {
    const isTopPinned = preferencesRef.current.topPinnedSessionIds.includes(sessionId);
    const session = sessionById.get(sessionId);
    const projectId = !isTopPinned && session ? pinnedProjectIdentity(session) || undefined : undefined;
    const removeProjectId = isTopPinned ? resolveEmptiedTopPinnedProject(sessionId) : undefined;
    enqueue({
      type: "set_session_top_pinned",
      sessionId,
      topPinned: !isTopPinned,
      ...(projectId ? { projectId } : {}),
      ...(removeProjectId ? { removeProjectId } : {}),
    });
  }, [enqueue, resolveEmptiedTopPinnedProject, sessionById]);

  const setSessionTopPinned = useCallback((sessionId: string, topPinned: boolean) => {
    const session = sessionById.get(sessionId);
    const projectId = topPinned && session ? pinnedProjectIdentity(session) || undefined : undefined;
    const removeProjectId = !topPinned ? resolveEmptiedTopPinnedProject(sessionId) : undefined;
    enqueue({
      type: "set_session_top_pinned",
      sessionId,
      topPinned,
      ...(projectId ? { projectId } : {}),
      ...(removeProjectId ? { removeProjectId } : {}),
    });
  }, [enqueue, resolveEmptiedTopPinnedProject, sessionById]);

  const moveTopPinnedSession = useCallback((source: string, target: string) => {
    enqueue({ type: "move_top_pinned_session", source, target, visibleIds: topPinnedSessionIds });
  }, [enqueue, topPinnedSessionIds]);

  const moveTopPinnedProject = useCallback((source: string, target: string, visibleProjects: string[]) => {
    enqueue({
      type: "move_top_pinned_project",
      source,
      target,
      visibleIds: orderTopPinnedProjects(visibleProjects, preferencesRef.current.topPinnedProjectOrder),
    });
  }, [enqueue]);

  const setSessionPinColor = useCallback((sessionId: string, color: SessionPinColor) => {
    enqueue({ type: "set_session_pin_color", sessionId, color });
  }, [enqueue]);

  const getProjectOrder = useCallback(
    (projects: string[]) => orderProjectsByPreference(projects, preferences.projectOrder),
    [preferences.projectOrder],
  );

  const moveProject = useCallback((source: string, target: string, visibleProjects: string[]) => {
    enqueue({
      type: "move_project",
      source,
      target,
      visibleIds: orderProjectsByPreference(visibleProjects, preferencesRef.current.projectOrder),
    });
  }, [enqueue]);


  const removeProjects = useCallback((ids: string[]) => {
    if (ids.length > 0) enqueue({ type: "remove_projects", ids });
  }, [enqueue]);

  return {
    sessionOrder,
    pinnedSessionIds,
    topPinnedSessionIds,
    rawTopPinnedSessionIds: preferences.topPinnedSessionIds,
    topPinnedSessionIdSet,
    topPinnedProjectOrder: preferences.topPinnedProjectOrder,
    sessionPinColors,
    getProjectOrder,
    moveSession,
    toggleSessionPinned,
    toggleSessionTopPinned,
    setSessionTopPinned,
    moveTopPinnedSession,
    moveTopPinnedProject,
    setSessionPinColor,
    moveProject,
    removeProjects,
  };
}
