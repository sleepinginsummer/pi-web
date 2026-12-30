import { CONFIGURED_TOOL_PRESET, SETTINGS_BUILTIN_TOOLS, isToolPreset, type ToolPreset } from "./tool-presets";
import { getBrowserStorage } from "./browser-storage";

// The old global pick would override defaultTools in unrelated projects.
const PRESETS = "pi-web:tool-preset-by-project";
const CUSTOM = "pi-web:custom-tools-by-project";
type StorageLike = Pick<Storage, "getItem" | "setItem">;

function readMap(storage: StorageLike | null, key: string): Record<string, unknown> {
  try {
    const map: unknown = JSON.parse(storage?.getItem(key) ?? "null");
    if (map && typeof map === "object" && !Array.isArray(map)) return { ...map };
  } catch {
    // Storage can be blocked or contain a malformed record.
  }
  return {};
}

function remember(storage: StorageLike | null, key: string, projectKey: string, value: unknown): void {
  if (!storage || !projectKey) return;
  try {
    storage.setItem(key, JSON.stringify({ ...readMap(storage, key), [projectKey]: value }));
  } catch {
    // Preferences are best-effort.
  }
}

export function getPreferredToolPreset(projectKey: string, storage: StorageLike | null = getBrowserStorage()): ToolPreset {
  const value = readMap(storage, PRESETS)[projectKey];
  return isToolPreset(value) ? value : CONFIGURED_TOOL_PRESET;
}

export function setPreferredToolPreset(projectKey: string, preset: ToolPreset, storage: StorageLike | null = getBrowserStorage()): void {
  remember(storage, PRESETS, projectKey, preset);
}

export function getPreferredCustomTools(projectKey: string, storage: StorageLike | null = getBrowserStorage()): string[] | null {
  const tools = readMap(storage, CUSTOM)[projectKey];
  if (!Array.isArray(tools) || tools.length === 0 || tools.some((tool) => !SETTINGS_BUILTIN_TOOLS.includes(tool))) return null;
  return [...new Set<string>(tools)];
}

export function setPreferredCustomTools(projectKey: string, tools: readonly string[] | null, storage: StorageLike | null = getBrowserStorage()): void {
  remember(storage, CUSTOM, projectKey, tools);
}
