import {
  uniqueCollapsedIds,
  type SidebarCollapseGroup,
  type SidebarPreferences,
} from "./sidebar-preference-state";

/**
 * 折叠状态的浏览器缓存。
 *
 * 服务端 `pi-web-sidebar-preferences.json` 是多设备的权威来源；这里的缓存只做两件事：
 * 首帧渲染时先按上次的折叠状态画（避免刷新后先展开再收起），以及把旧版只存本地的折叠记录迁移到服务端。
 */
const COLLAPSED_PROJECTS_STORAGE_KEY = "pi-web:collapsed-projects";
const COLLAPSED_TOP_PINNED_STORAGE_KEY = "pi-web:collapsed-top-pinned-projects";
const COLLAPSED_TEAMS_STORAGE_KEY = "pi-web:collapsed-teams";
const COLLAPSED_MIGRATION_STORAGE_KEY = "pi-web:collapsed-synced";

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function getBrowserStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function readCollapsedKey(group: SidebarCollapseGroup, key: string, storage: StorageLike | null): string[] {
  if (!storage) return [];
  try {
    return uniqueCollapsedIds(group, JSON.parse(storage.getItem(key) ?? "[]"));
  } catch {
    return [];
  }
}

function writeCollapsedKey(key: string, ids: readonly string[], storage: StorageLike | null): void {
  if (!storage) return;
  try {
    if (ids.length === 0) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(ids));
  } catch {
    // 浏览器隐私模式或存储配额异常不应阻断折叠操作。
  }
}

export interface CollapsedCache {
  projects: string[];
  topPinnedProjects: string[];
  teams: string[];
}

export function readCollapsedCache(storage: StorageLike | null = getBrowserStorage()): CollapsedCache {
  return {
    projects: readCollapsedKey("project", COLLAPSED_PROJECTS_STORAGE_KEY, storage),
    topPinnedProjects: readCollapsedKey("top-pinned-project", COLLAPSED_TOP_PINNED_STORAGE_KEY, storage),
    teams: readCollapsedKey("team", COLLAPSED_TEAMS_STORAGE_KEY, storage),
  };
}

export function saveCollapsedCache(
  state: Pick<SidebarPreferences, "collapsedProjects" | "collapsedTopPinnedProjects" | "collapsedTeams">,
  storage: StorageLike | null = getBrowserStorage(),
): void {
  writeCollapsedKey(COLLAPSED_PROJECTS_STORAGE_KEY, state.collapsedProjects, storage);
  writeCollapsedKey(COLLAPSED_TOP_PINNED_STORAGE_KEY, state.collapsedTopPinnedProjects, storage);
  writeCollapsedKey(COLLAPSED_TEAMS_STORAGE_KEY, state.collapsedTeams, storage);
}

/** 旧版折叠记录只迁移一次；之后取消折叠不能被其他设备的旧缓存推回去。 */
export function hasCollapsedMigrationCompleted(storage: StorageLike | null = getBrowserStorage()): boolean {
  if (!storage) return true;
  try {
    return storage.getItem(COLLAPSED_MIGRATION_STORAGE_KEY) === "1";
  } catch {
    return true;
  }
}

export function markCollapsedMigrationCompleted(storage: StorageLike | null = getBrowserStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(COLLAPSED_MIGRATION_STORAGE_KEY, "1");
  } catch {
    // 写不了标记就下次再试，迁移动作本身幂等。
  }
}
