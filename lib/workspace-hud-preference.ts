/**
 * 右上角工作区浮卡的界面状态：保存在当前浏览器，所有会话共享。
 *
 * - 整卡折叠/展开只记录用户的显式选择；没有记录时由 WorkspaceHud 按会话活动推断默认值，
 *   并保留新会话/新活动自动展开的行为。
 * - 栏目开合、子代理入口显隐、MCP 开合与服务器展开同样跨会话共用，刷新或切换会话不必重摆。
 *
 * localStorage 不可用（隐私模式、配额满）时退回默认值，忽略写入错误。
 */
import { getBrowserStorage } from "./browser-storage";

const COLLAPSED_KEY = "pi-web:workspace-hud-collapsed";
const SECTIONS_KEY = "pi-web:workspace-hud-sections";
const SUBAGENTS_VISIBLE_KEY = "pi-web:workspace-hud-subagents-visible";
const MCP_OPEN_KEY = "pi-web:workspace-hud-mcp-open";
const MCP_EXPANDED_SERVERS_KEY = "pi-web:workspace-hud-mcp-expanded-servers";

export const WORKSPACE_HUD_SECTIONS = [
  "changes",
  "artifacts",
  "servers",
  "tasks",
  "todos",
  "subagents",
] as const;

export type WorkspaceHudSectionKey = (typeof WORKSPACE_HUD_SECTIONS)[number];
export type WorkspaceHudSectionsState = Record<WorkspaceHudSectionKey, boolean>;
export type WorkspaceHudExpandedServers = Record<string, boolean>;

function readRaw(key: string, storage: Storage | null): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function writeRaw(key: string, value: string, storage: Storage | null): void {
  if (!storage) return;
  try {
    storage.setItem(key, value);
  } catch {
    // 记住状态只是偏好，不影响当前显示。
  }
}

function readBooleanObject<T extends string>(
  key: string,
  keys: readonly T[],
  storage: Storage | null,
): Partial<Record<T, boolean>> {
  const raw = readRaw(key, storage);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Partial<Record<T, boolean>> = {};
    for (const itemKey of keys) {
      const value = (parsed as Record<string, unknown>)[itemKey];
      if (typeof value === "boolean") result[itemKey] = value;
    }
    return result;
  } catch {
    return {};
  }
}

/** 用户显式选择的整卡折叠状态；未保存过时返回 null。 */
export function loadWorkspaceHudCollapsed(storage: Storage | null = getBrowserStorage()): boolean | null {
  const raw = readRaw(COLLAPSED_KEY, storage);
  if (raw === "true") return true;
  if (raw === "false") return false;
  return null;
}

export function saveWorkspaceHudCollapsed(collapsed: boolean, storage: Storage | null = getBrowserStorage()): void {
  writeRaw(COLLAPSED_KEY, String(collapsed), storage);
}

export function defaultWorkspaceHudSections(): WorkspaceHudSectionsState {
  return {
    changes: false,
    artifacts: false,
    servers: false,
    tasks: false,
    todos: false,
    subagents: false,
  };
}

export function loadWorkspaceHudSections(storage: Storage | null = getBrowserStorage()): WorkspaceHudSectionsState {
  const stored = readBooleanObject(SECTIONS_KEY, WORKSPACE_HUD_SECTIONS, storage);
  return { ...defaultWorkspaceHudSections(), ...stored };
}

export function saveWorkspaceHudSections(
  sections: WorkspaceHudSectionsState,
  storage: Storage | null = getBrowserStorage(),
): void {
  writeRaw(SECTIONS_KEY, JSON.stringify(sections), storage);
}

export function loadWorkspaceHudSubagentsVisible(storage: Storage | null = getBrowserStorage()): boolean {
  return readRaw(SUBAGENTS_VISIBLE_KEY, storage) !== "false";
}

export function saveWorkspaceHudSubagentsVisible(
  visible: boolean,
  storage: Storage | null = getBrowserStorage(),
): void {
  writeRaw(SUBAGENTS_VISIBLE_KEY, String(visible), storage);
}

export function loadWorkspaceHudMcpOpen(storage: Storage | null = getBrowserStorage()): boolean {
  return readRaw(MCP_OPEN_KEY, storage) === "true";
}

export function saveWorkspaceHudMcpOpen(open: boolean, storage: Storage | null = getBrowserStorage()): void {
  writeRaw(MCP_OPEN_KEY, String(open), storage);
}

export function loadWorkspaceHudMcpExpandedServers(
  storage: Storage | null = getBrowserStorage(),
): WorkspaceHudExpandedServers {
  const raw = readRaw(MCP_EXPANDED_SERVERS_KEY, storage);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: WorkspaceHudExpandedServers = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "boolean") result[key] = value;
    }
    return result;
  } catch {
    return {};
  }
}

export function saveWorkspaceHudMcpExpandedServers(
  expanded: WorkspaceHudExpandedServers,
  storage: Storage | null = getBrowserStorage(),
): void {
  writeRaw(MCP_EXPANDED_SERVERS_KEY, JSON.stringify(expanded), storage);
}
