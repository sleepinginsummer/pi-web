import { portablePathIdentity } from "./path-equality";

/** Pin 角标可选色；默认色不落盘，旧数据因此无需迁移。 */
export const SESSION_PIN_COLORS = {
  yellow: { background: "#eab308", foreground: "#713f12" },
  orange: { background: "#f97316", foreground: "#431407" },
  red: { background: "#ef4444", foreground: "#450a0a" },
  green: { background: "#22c55e", foreground: "#14532d" },
  blue: { background: "#3b82f6", foreground: "#082f49" },
  purple: { background: "#a855f7", foreground: "#3b0764" },
  pink: { background: "#ec4899", foreground: "#500724" },
  gray: { background: "#94a3b8", foreground: "#1e293b" },
} as const;

export type SessionPinColor = keyof typeof SESSION_PIN_COLORS;
export const DEFAULT_SESSION_PIN_COLOR: SessionPinColor = "yellow";
export const SESSION_PIN_COLOR_IDS = Object.keys(SESSION_PIN_COLORS) as SessionPinColor[];

export function isSessionPinColor(value: unknown): value is SessionPinColor {
  return typeof value === "string" && Object.hasOwn(SESSION_PIN_COLORS, value);
}

export interface SidebarPreferences {
  version: 1;
  revision: number;
  legacyMigrationCompleted: boolean;
  projectOrder: string[];
  sessionOrder: string[];
  pinnedSessionIds: string[];
  /** 顶部独立置顶区的有序会话 ID 列表，与项目内彩色标记（pinnedSessionIds）相互独立。 */
  topPinnedSessionIds: string[];
  /** 顶部独立置顶区的有序项目分组标识列表，与下方项目列表顺序独立，删除单个会话时保持组序稳定。 */
  topPinnedProjectOrder: string[];
  /** 只保存已 Pin 且非默认色的会话。 */
  sessionPinColors: Record<string, SessionPinColor>;
  /** 普通项目列表里折叠的项目，键为路径身份（portablePathIdentity），与置顶区互不影响。 */
  collapsedProjects: string[];
  /** 顶部置顶区里折叠的项目分组，键同 collapsedProjects；两者分开记录，同项目在两处可各自折叠。 */
  collapsedTopPinnedProjects: string[];
  /** 折叠的团队，按团队 id 记录。 */
  collapsedTeams: string[];
}

/** 折叠作用域：普通项目列表、顶部置顶区分组、团队分组。 */
export type SidebarCollapseGroup = "project" | "top-pinned-project" | "team";

export type SidebarPreferenceAction =
  | { type: "move_project"; source: string; target: string; visibleIds: string[] }
  | { type: "move_session"; source: string; target: string; visibleIds: string[] }
  | { type: "set_session_pinned"; sessionId: string; pinned: boolean }
  | { type: "set_session_pin_color"; sessionId: string; color: SessionPinColor }
  | { type: "set_session_top_pinned"; sessionId: string; topPinned: boolean; projectId?: string; removeProjectId?: string }
  | { type: "move_top_pinned_session"; source: string; target: string; visibleIds: string[] }
  | { type: "move_top_pinned_project"; source: string; target: string; visibleIds: string[] }
  | { type: "sync_top_pinned_projects"; projectIds: string[] }
  | { type: "remove_projects"; ids: string[] }
  | { type: "remove_sessions"; ids: string[]; removedTopPinnedProjectIds?: string[] }
  | { type: "merge_legacy"; sessionOrder: string[]; pinnedSessionIds: string[] }
  | { type: "set_collapsed_groups"; group: SidebarCollapseGroup; ids: string[]; collapsed: boolean }
  | { type: "merge_legacy_collapsed"; projects: string[]; topPinnedProjects: string[]; teams: string[] };

export function uniquePreferenceIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string" && item.length > 0))];
}

function normalizeProjectOrderId(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(trimmed);
  const slashed = windows ? trimmed.replace(/\\/g, "/") : trimmed;
  const normalized = slashed.length > 1 ? slashed.replace(/\/+$/, "") : slashed;
  return windows ? normalized.toLowerCase() : normalized;
}

function uniqueNormalizedProjectIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0) continue;
    const identity = normalizeProjectOrderId(item);
    if (!identity || seen.has(identity)) continue;
    seen.add(identity);
    normalized.push(identity);
  }
  return normalized;
}

/** 折叠键统一成路径身份，浏览器按同一键判断折叠，worktree 行也能对上父组。 */
export function uniqueCollapsedIds(group: SidebarCollapseGroup, value: unknown): string[] {
  const ids = uniquePreferenceIds(value);
  if (group === "team") return ids;
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const identity = portablePathIdentity(id);
    if (seen.has(identity)) continue;
    seen.add(identity);
    normalized.push(identity);
  }
  return normalized;
}

function sameIdSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const values = new Set(left);
  return right.every((id) => values.has(id));
}

/** 折叠动作带显式目标值，冲突重放不需要推断旧状态。 */
function setCollapsedIds(ids: string[], targets: string[], collapsed: boolean): string[] {
  const targetSet = new Set(targets);
  const kept = ids.filter((id) => !targetSet.has(id));
  return collapsed ? [...kept, ...targets] : kept;
}

function mergeCollapsedIds(current: string[], incoming: string[]): string[] {
  if (incoming.length === 0) return current;
  const existing = new Set(current);
  const missing = incoming.filter((id) => !existing.has(id));
  return missing.length === 0 ? current : [...current, ...missing];
}

export function emptySidebarPreferences(): SidebarPreferences {
  return {
    version: 1,
    revision: 0,
    legacyMigrationCompleted: false,
    projectOrder: [],
    sessionOrder: [],
    pinnedSessionIds: [],
    topPinnedSessionIds: [],
    topPinnedProjectOrder: [],
    sessionPinColors: {},
    collapsedProjects: [],
    collapsedTopPinnedProjects: [],
    collapsedTeams: [],
  };
}

function withoutPinColors(colors: Record<string, SessionPinColor>, ids: string[]): Record<string, SessionPinColor> {
  const removed = new Set(ids);
  return Object.fromEntries(Object.entries(colors).filter(([id]) => !removed.has(id)));
}

function parseSessionPinColors(value: unknown, pinnedSessionIds: string[]): Record<string, SessionPinColor> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const pinned = new Set(pinnedSessionIds);
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, SessionPinColor] => (
    pinned.has(entry[0]) && isSessionPinColor(entry[1]) && entry[1] !== DEFAULT_SESSION_PIN_COLOR
  )));
}

export function parseSidebarPreferences(value: unknown): SidebarPreferences {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return emptySidebarPreferences();
  const raw = value as Partial<SidebarPreferences>;
  const pinnedSessionIds = uniquePreferenceIds(raw.pinnedSessionIds);
  return {
    version: 1,
    revision: Number.isSafeInteger(raw.revision) && (raw.revision ?? -1) >= 0 ? raw.revision! : 0,
    legacyMigrationCompleted: raw.legacyMigrationCompleted === true,
    projectOrder: uniquePreferenceIds(raw.projectOrder),
    sessionOrder: uniquePreferenceIds(raw.sessionOrder),
    pinnedSessionIds,
    topPinnedSessionIds: uniquePreferenceIds(raw.topPinnedSessionIds),
    topPinnedProjectOrder: uniqueNormalizedProjectIds(raw.topPinnedProjectOrder),
    sessionPinColors: parseSessionPinColors(raw.sessionPinColors, pinnedSessionIds),
    collapsedProjects: uniqueCollapsedIds("project", raw.collapsedProjects),
    collapsedTopPinnedProjects: uniqueCollapsedIds("top-pinned-project", raw.collapsedTopPinnedProjects),
    collapsedTeams: uniqueCollapsedIds("team", raw.collapsedTeams),
  };
}

function moveVisibleItem(storedOrder: string[], visibleIds: string[], source: string, target: string): string[] {
  const visible = uniquePreferenceIds(visibleIds);
  if (!visible.includes(source) || !visible.includes(target) || source === target) return storedOrder;
  const visibleSet = new Set(visible);
  const hidden = storedOrder.filter((id) => !visibleSet.has(id));
  const nextVisible = [...visible];
  const sourceIndex = nextVisible.indexOf(source);
  const targetIndex = nextVisible.indexOf(target);
  nextVisible.splice(sourceIndex, 1);
  nextVisible.splice(targetIndex, 0, source);
  return [...nextVisible, ...hidden];
}

function moveTopPinnedItem(storedIds: string[], visibleIds: string[], source: string, target: string): string[] {
  const currentSet = new Set(storedIds);
  if (!currentSet.has(source) || !currentSet.has(target) || source === target) return storedIds;
  const validVisible = uniquePreferenceIds(visibleIds).filter((id) => currentSet.has(id));
  return moveVisibleItem(storedIds, validVisible, source, target);
}

function setPinned(ids: string[], id: string, pinned: boolean): string[] {
  const next = ids.filter((item) => item !== id);
  if (pinned && id) next.push(id);
  return next;
}

function setTopPinned(ids: string[], id: string, topPinned: boolean): string[] {
  const next = ids.filter((item) => item !== id);
  if (topPinned && id) next.unshift(id);
  return next;
}

function mergeOrder(current: string[], legacy: string[]): string[] {
  const next = [...current];
  const seen = new Set(next);
  for (const id of uniquePreferenceIds(legacy)) {
    if (!seen.has(id)) {
      next.push(id);
      seen.add(id);
    }
  }
  return next;
}

function sameIds(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function removeIds(ids: string[], removedIds: string[]): string[] {
  const removed = new Set(uniquePreferenceIds(removedIds));
  return ids.filter((id) => !removed.has(id));
}

/** 服务端与客户端乐观更新共用同一动作语义。 */
export function reduceSidebarPreferences(
  current: SidebarPreferences,
  action: SidebarPreferenceAction,
  incrementRevision: boolean,
): SidebarPreferences {
  if (action.type === "merge_legacy" && current.legacyMigrationCompleted) return current;
  if (action.type === "remove_projects") {
    const projectOrder = removeIds(current.projectOrder, action.ids);
    const removedProjectIdentities = uniqueNormalizedProjectIds(action.ids);
    const topPinnedProjectOrder = removeIds(current.topPinnedProjectOrder, removedProjectIdentities);
    // 折叠记录按路径身份清理，移除项目后不残留无法再显示的键。
    const removedCollapseIds = uniqueCollapsedIds("project", action.ids);
    const collapsedProjects = removeIds(current.collapsedProjects, removedCollapseIds);
    const collapsedTopPinnedProjects = removeIds(current.collapsedTopPinnedProjects, removedCollapseIds);
    if (
      sameIds(projectOrder, current.projectOrder)
      && sameIds(topPinnedProjectOrder, current.topPinnedProjectOrder)
      && sameIds(collapsedProjects, current.collapsedProjects)
      && sameIds(collapsedTopPinnedProjects, current.collapsedTopPinnedProjects)
    ) return current;
    return {
      ...current,
      revision: current.revision + (incrementRevision ? 1 : 0),
      projectOrder,
      topPinnedProjectOrder,
      collapsedProjects,
      collapsedTopPinnedProjects,
    };
  }
  if (action.type === "remove_sessions") {
    const sessionOrder = removeIds(current.sessionOrder, action.ids);
    const pinnedSessionIds = removeIds(current.pinnedSessionIds, action.ids);
    const topPinnedSessionIds = removeIds(current.topPinnedSessionIds, action.ids);
    const removedProjectIdentities = uniqueNormalizedProjectIds(action.removedTopPinnedProjectIds ?? []);
    const topPinnedProjectOrder = removedProjectIdentities.length > 0
      ? removeIds(current.topPinnedProjectOrder, removedProjectIdentities)
      : current.topPinnedProjectOrder;
    if (
      sameIds(sessionOrder, current.sessionOrder)
      && sameIds(pinnedSessionIds, current.pinnedSessionIds)
      && sameIds(topPinnedSessionIds, current.topPinnedSessionIds)
      && sameIds(topPinnedProjectOrder, current.topPinnedProjectOrder)
    ) return current;
    return {
      ...current,
      revision: current.revision + (incrementRevision ? 1 : 0),
      sessionOrder,
      pinnedSessionIds,
      topPinnedSessionIds,
      topPinnedProjectOrder,
      sessionPinColors: withoutPinColors(current.sessionPinColors, action.ids),
    };
  }
  if (action.type === "set_collapsed_groups") {
    const ids = uniqueCollapsedIds(action.group, action.ids);
    if (ids.length === 0) return current;
    const field = action.group === "project"
      ? "collapsedProjects"
      : action.group === "top-pinned-project" ? "collapsedTopPinnedProjects" : "collapsedTeams";
    const nextIds = setCollapsedIds(current[field], ids, action.collapsed);
    if (sameIdSet(nextIds, current[field])) return current;
    const next: SidebarPreferences = { ...current, revision: current.revision + (incrementRevision ? 1 : 0) };
    next[field] = nextIds;
    return next;
  }
  if (action.type === "merge_legacy_collapsed") {
    // 本机浏览器里的旧折叠记录只补进服务端，绝不删除服务端已有项。
    const collapsedProjects = mergeCollapsedIds(current.collapsedProjects, uniqueCollapsedIds("project", action.projects));
    const collapsedTopPinnedProjects = mergeCollapsedIds(current.collapsedTopPinnedProjects, uniqueCollapsedIds("top-pinned-project", action.topPinnedProjects));
    const collapsedTeams = mergeCollapsedIds(current.collapsedTeams, uniqueCollapsedIds("team", action.teams));
    if (
      collapsedProjects === current.collapsedProjects
      && collapsedTopPinnedProjects === current.collapsedTopPinnedProjects
      && collapsedTeams === current.collapsedTeams
    ) return current;
    return {
      ...current,
      revision: current.revision + (incrementRevision ? 1 : 0),
      collapsedProjects,
      collapsedTopPinnedProjects,
      collapsedTeams,
    };
  }
  if (action.type === "set_session_pin_color") {
    const previous = Object.hasOwn(current.sessionPinColors, action.sessionId) ? current.sessionPinColors[action.sessionId] : DEFAULT_SESSION_PIN_COLOR;
    if (!current.pinnedSessionIds.includes(action.sessionId) || previous === action.color) return current;
    const sessionPinColors = withoutPinColors(current.sessionPinColors, [action.sessionId]);
    return {
      ...current,
      revision: current.revision + (incrementRevision ? 1 : 0),
      sessionPinColors: action.color === DEFAULT_SESSION_PIN_COLOR ? sessionPinColors : { ...sessionPinColors, [action.sessionId]: action.color },
    };
  }
  if (action.type === "move_top_pinned_session") {
    const topPinnedSessionIds = moveTopPinnedItem(current.topPinnedSessionIds, action.visibleIds, action.source, action.target);
    if (sameIds(topPinnedSessionIds, current.topPinnedSessionIds)) return current;
    return { ...current, revision: current.revision + (incrementRevision ? 1 : 0), topPinnedSessionIds };
  }
  if (action.type === "move_top_pinned_project") {
    const visible = uniqueNormalizedProjectIds(action.visibleIds);
    const source = normalizeProjectOrderId(action.source);
    const target = normalizeProjectOrderId(action.target);
    const topPinnedProjectOrder = moveVisibleItem(current.topPinnedProjectOrder, visible, source, target);
    if (sameIds(topPinnedProjectOrder, current.topPinnedProjectOrder)) return current;
    return { ...current, revision: current.revision + (incrementRevision ? 1 : 0), topPinnedProjectOrder };
  }
  if (action.type === "sync_top_pinned_projects") {
    // 初始化同步只补齐服务端尚未记录的项目，绝不因客户端会话列表较旧而删除服务端已有组序。
    const incoming = uniqueNormalizedProjectIds(action.projectIds);
    const existingSet = new Set(current.topPinnedProjectOrder);
    const missing = incoming.filter((id) => !existingSet.has(id));
    if (missing.length === 0) return current;
    return {
      ...current,
      revision: current.revision + (incrementRevision ? 1 : 0),
      topPinnedProjectOrder: [...missing, ...current.topPinnedProjectOrder],
    };
  }
  const next = { ...current, revision: current.revision + (incrementRevision ? 1 : 0) };
  switch (action.type) {
    case "move_project":
      next.projectOrder = moveVisibleItem(current.projectOrder, action.visibleIds, action.source, action.target);
      break;
    case "move_session":
      next.sessionOrder = moveVisibleItem(current.sessionOrder, action.visibleIds, action.source, action.target);
      break;
    case "set_session_pinned":
      next.pinnedSessionIds = setPinned(current.pinnedSessionIds, action.sessionId, action.pinned);
      // 取消 Pin 后颜色不保留，再次 Pin 回到默认色。
      if (!action.pinned) next.sessionPinColors = withoutPinColors(current.sessionPinColors, [action.sessionId]);
      break;
    case "set_session_top_pinned":
      next.topPinnedSessionIds = setTopPinned(current.topPinnedSessionIds, action.sessionId, action.topPinned);
      if (action.topPinned && action.projectId) {
        const projectIdentity = normalizeProjectOrderId(action.projectId);
        // 已有项目保持原组序，避免再置顶同项目会话时顶乱已排好的置顶项目顺序；新项目置顶到最前面。
        if (projectIdentity && !current.topPinnedProjectOrder.includes(projectIdentity)) {
          next.topPinnedProjectOrder = [projectIdentity, ...current.topPinnedProjectOrder];
        }
      } else if (!action.topPinned && action.removeProjectId) {
        const projectIdentity = normalizeProjectOrderId(action.removeProjectId);
        if (projectIdentity) {
          next.topPinnedProjectOrder = removeIds(current.topPinnedProjectOrder, [projectIdentity]);
        }
      }
      break;
    case "merge_legacy":
      next.sessionOrder = mergeOrder(current.sessionOrder, action.sessionOrder);
      next.pinnedSessionIds = mergeOrder(current.pinnedSessionIds, action.pinnedSessionIds);
      next.legacyMigrationCompleted = true;
      break;
  }
  return next;
}

function orderVisibleIdsByStored(visibleIds: string[], storedOrder: string[]): string[] {
  const visible = uniquePreferenceIds(visibleIds);
  const visibleSet = new Set(visible);
  const retained = storedOrder.filter((id) => visibleSet.has(id));
  const retainedSet = new Set(retained);
  return [...retained, ...visible.filter((id) => !retainedSet.has(id))];
}

/** 冲突后只重建顺序动作的可见基线；Pin 的显式目标值可以直接重放。 */
export function rebaseSidebarPreferenceAction(
  current: SidebarPreferences,
  action: SidebarPreferenceAction,
): SidebarPreferenceAction {
  if (action.type === "move_project") {
    // 新出现的父组与界面保持同一基线；追加到末尾会反转首次拖拽的移动方向。
    return { ...action, visibleIds: orderProjectsByPreference(action.visibleIds, current.projectOrder) };
  }
  if (action.type === "move_session") {
    return { ...action, visibleIds: orderVisibleIdsByStored(action.visibleIds, current.sessionOrder) };
  }
  if (action.type === "move_top_pinned_session") {
    const visibleSet = new Set(uniquePreferenceIds(action.visibleIds));
    return { ...action, visibleIds: current.topPinnedSessionIds.filter((id) => visibleSet.has(id)) };
  }
  if (action.type === "move_top_pinned_project") {
    return { ...action, visibleIds: orderTopPinnedProjects(action.visibleIds, current.topPinnedProjectOrder) };
  }
  if (action.type === "sync_top_pinned_projects") {
    // 冲突后放弃基于旧快照推导的同步集合，等待客户端拿到最新服务端快照后再按需补齐。
    return { type: "sync_top_pinned_projects", projectIds: [] };
  }
  if (action.type === "set_session_top_pinned" && action.removeProjectId) {
    // 冲突说明其他窗口可能已改动同项目的置顶会话，重放时不再附带基于旧快照推断的项目清理。
    return {
      type: action.type,
      sessionId: action.sessionId,
      topPinned: action.topPinned,
      ...(action.projectId ? { projectId: action.projectId } : {}),
    };
  }
  if (action.type === "remove_sessions" && action.removedTopPinnedProjectIds) {
    return { type: action.type, ids: action.ids };
  }
  return action;
}

/** 置顶区项目分组按独立偏好排序：已记录项目保留手排顺序，新出现的置顶项目排在最前面。 */
export function orderTopPinnedProjects(visibleProjectIds: readonly string[], storedOrder: readonly string[]): string[] {
  const visible = uniqueNormalizedProjectIds(visibleProjectIds);
  const visibleSet = new Set(visible);
  const retained = uniqueNormalizedProjectIds(storedOrder).filter((id) => visibleSet.has(id));
  const retainedSet = new Set(retained);
  const added = visible.filter((id) => !retainedSet.has(id));
  return [...added, ...retained];
}

export function reconcileSessionPreferenceOrder(
  sessions: readonly { id: string; created: string }[],
  storedOrder: string[],
): string[] {
  const existingIds = new Set(sessions.map((session) => session.id));
  const retained = storedOrder.filter((id) => existingIds.has(id));
  const retainedIds = new Set(retained);
  const added = sessions
    .filter((session) => !retainedIds.has(session.id))
    .sort((left, right) => right.created.localeCompare(left.created))
    .map((session) => session.id);
  return [...added, ...retained];
}

export function orderProjectsByPreference(projects: string[], storedOrder: string[]): string[] {
  const unique = [...new Set(projects)];
  const visible = new Set(unique);
  const retained = storedOrder.filter((project) => visible.has(project));
  const retainedSet = new Set(retained);
  const added = unique
    .filter((project) => !retainedSet.has(project))
    .sort((left, right) => left.localeCompare(right, undefined, { sensitivity: "base", numeric: true }));
  // 未登记的新增项目排在顶部，已有项目继续沿用用户保存的顺序。
  return [...added, ...retained];
}
