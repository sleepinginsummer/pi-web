import type { TabOpen } from "./tab-session";

export interface InitialNavigation {
  requestedCwd: string | null;
  sessionId: string | null;
  /** `sessionId` is this tab's memory (`withTabOpen`), not the URL's `?session=`. */
  sessionFromTab?: boolean;
  /** 这个空白草稿带着本标签页的顶部置顶创建意图（首条消息前刷新后仍要置顶）。 */
  newSessionTopPin?: boolean;
  sidebarCollapsed: boolean;
}

export function getInitialNavigation(
  searchParams: Pick<URLSearchParams, "get">,
): InitialNavigation {
  const requestedCwd = searchParams.get("cwd")?.trim() || null;

  return {
    requestedCwd,
    sessionId: requestedCwd ? null : (searchParams.get("session") || null),
    sidebarCollapsed: searchParams.get("sidebar") === "collapsed",
  };
}

/**
 * Apply per-tab memory to a navigation snapshot that was taken from the URL
 * alone. Returns the same object when this tab has nothing stored, when the
 * URL chose a session, or when the URL chose a different cwd.
 *
 * A remembered session fills `sessionId` and sets `sessionFromTab`. A
 * remembered new-session composer fills `requestedCwd` so reload shows that
 * UI instead of the previous chat. When that composer was opened from the
 * top-pinned section, `newSessionTopPin` rides along — including a reload
 * whose URL already names the same cwd.
 *
 * Call this after mount. Reading sessionStorage during the first client render
 * (including a `useState` initializer) makes SSR HTML diverge from the client
 * tree — sessionStorage is empty on the server — and React reports a
 * hydration text mismatch in the sidebar / placeholder.
 */
export function withTabOpen(
  navigation: InitialNavigation,
  tabOpen: TabOpen | null,
): InitialNavigation {
  if (!tabOpen) return navigation;
  if (navigation.sessionId) return navigation;
  // URL 已经指定了 cwd：只有当它和本标签页记的空白草稿是同一个目录时，才补回置顶意图。
  // 目录不一致说明这个 URL 属于另一次浏览，不能把旧的置顶意图套到别的目录上。
  if (navigation.requestedCwd) {
    if (tabOpen.kind !== "new" || !tabOpen.topPin || tabOpen.cwd !== navigation.requestedCwd) {
      return navigation;
    }
    return navigation.newSessionTopPin
      ? navigation
      : { ...navigation, newSessionTopPin: true };
  }
  if (tabOpen.kind === "session") {
    return { ...navigation, sessionId: tabOpen.sessionId, sessionFromTab: true };
  }
  return {
    ...navigation,
    requestedCwd: tabOpen.cwd,
    ...(tabOpen.topPin ? { newSessionTopPin: true } : {}),
  };
}

/**
 * The session the URL's `?session=` asked for, or null (none, or one this tab
 * remembered). When that session is gone, nothing takes its place: the
 * project the sidebar then adopts does not restore its last open session, as
 * a project switch does, nor put that session in the URL (#1168). A gone
 * session that only this tab remembered falls back as a fresh tab does.
 */
export function linkedSessionId(navigation: InitialNavigation): string | null {
  return navigation.sessionFromTab ? null : navigation.sessionId;
}
