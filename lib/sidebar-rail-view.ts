import type { SidebarRailView } from "@/components/SidebarRail";

/** 侧栏当前视图只存在本机浏览器：每台设备可以停在不同的一级入口上。 */
const STORAGE_KEY = "pi-web:sidebar-view";

const VIEWS: readonly SidebarRailView[] = ["messages", "pinned", "teams", "projects"];

export function isSidebarRailView(value: unknown): value is SidebarRailView {
  return typeof value === "string" && (VIEWS as readonly string[]).includes(value);
}

export function loadSidebarRailView(): SidebarRailView {
  if (typeof window === "undefined") return "projects";
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return isSidebarRailView(raw) ? raw : "projects";
  } catch {
    return "projects";
  }
}

export function saveSidebarRailView(view: SidebarRailView): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, view);
  } catch {
    // 隐私模式或配额满时忽略：视图偏好不是关键数据。
  }
}
