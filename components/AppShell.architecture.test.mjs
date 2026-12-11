import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const appShell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const topBar = await readFile(new URL("./AppTopBar.tsx", import.meta.url), "utf8");
const filePanelHook = await readFile(new URL("../hooks/useFilePanel.ts", import.meta.url), "utf8");
const topPanelHook = await readFile(new URL("../hooks/useTopPanel.ts", import.meta.url), "utf8");
const sessionNavigationHook = await readFile(new URL("../hooks/useSessionNavigation.ts", import.meta.url), "utf8");
const sessionNotificationsHook = await readFile(new URL("../hooks/useSessionNotifications.ts", import.meta.url), "utf8");
const completionNotificationHook = await readFile(new URL("../hooks/useCompletionNotification.ts", import.meta.url), "utf8");
const floatingNotificationHook = await readFile(new URL("../hooks/useFloatingSessionNotifications.ts", import.meta.url), "utf8");

test("keeps AppShell as an orchestrator instead of restoring inline feature ownership", () => {
  assert.match(appShell, /useProjectTrust\(/);
  assert.match(appShell, /useSessionPresentation\(/);
  assert.match(appShell, /useSessionAutoName\(/);
  assert.match(appShell, /useSessionNavigation\(/);
  assert.match(appShell, /useFilePanel\(/);
  assert.match(appShell, /<AppTopBar/);
  assert.match(appShell, /<AppTopPanels/);
  assert.doesNotMatch(appShell, /setFileTabs|setRightPanelOpen|const handleCloseFileTab/);
  assert.doesNotMatch(appShell, /new ResizeObserver/);
  assert.doesNotMatch(appShell, /fetch\(`?\/api\/project-trust|setProjectTrust|setSessionStats|setSystemPrompt|setContextUsage/);
  assert.match(appShell, /useSessionNotifications\(/);
  assert.match(appShell, /<FloatingSessionNotifications/);
  assert.doesNotMatch(appShell, /setNotifications|upsertFloatingSessionNotification|dismissFloatingSessionNotification/);
});

test("keeps notification delivery and floating queue behind neutral contracts", () => {
  assert.match(sessionNotificationsHook, /useCompletionNotification/);
  assert.match(sessionNotificationsHook, /useFloatingSessionNotifications/);
  assert.match(completionNotificationHook, /@\/lib\/session-notifications/);
  assert.match(floatingNotificationHook, /@\/lib\/session-notifications/);
  assert.doesNotMatch(floatingNotificationHook, /useCompletionNotification/);
});

test("keeps top bar responsibilities split into focused controls", () => {
  assert.match(topBar, /function SessionTopBarControls/);
  // 分支导航按需加载（components/lazy.tsx）：顶栏只判断有没有分支，组件进首屏的话
  // 这次拆分就白做了。
  assert.match(topBar, /<LazyBranchNavigator/);
  assert.match(topBar, /import \{ hasSessionBranches \} from "@\/lib\/session-branches"/);
  assert.match(topBar, /<ShadowSessionToggle/);
  assert.match(topBar, /<SessionStatsButton/);
  assert.doesNotMatch(topBar, /AppearanceControls|supportedLocales|toggleTheme|common\.language/);
});

test("keeps file panel state independent from presentation components", () => {
  assert.match(filePanelHook, /@\/lib\/file-panel-model/);
  assert.doesNotMatch(filePanelHook, /@\/components\/TabBar/);
});

test("closes every file tab while preserving an open terminal", () => {
  assert.match(appShell, /const handleCloseAllFileTabs = useCallback/);
  // 激活中的子代理或服务器预览标签保持激活；否则沿用激活中或最后一个终端。
  assert.match(appShell, /const nextTerminalId = activeTerminalTabId \?\? \(activeOverlayTabId \? null : terminalTabs\.at\(-1\)\?\.id \?\? null\)/);
  assert.match(appShell, /clearFileTabs\(\);[\s\S]*?if \(nextTerminalId\) activatePanelTab\(nextTerminalId\)[\s\S]*?else if \(nextAgentId\) openFilePanel\(\)/);
  assert.match(appShell, /fileTabs\.length > 0[\s\S]*?onClick=\{handleCloseAllFileTabs\}[\s\S]*?files\.closeAllTabs/);
});

test("does not duplicate branch dropdown measurement in the generic top panel hook", () => {
  assert.match(topPanelHook, /activePanel === "branches"/);
  assert.match(topPanelHook, /setPosition\(null\)/);
});

test("exposes semantic session navigation commands instead of mutable internals", () => {
  const publicApi = sessionNavigationHook.slice(sessionNavigationHook.lastIndexOf("return {"));
  assert.match(publicApi, /applyGeneratedTitle/);
  assert.match(publicApi, /leaveWorkspace/);
  assert.match(publicApi, /updateDraftCwd/);
  assert.doesNotMatch(publicApi, /setSelectedSession|setNewSessionCwd|setInitialSessionRestored/);
  assert.doesNotMatch(publicApi, /activeSessionIdRef|suppressCwdBumpRef/);
});

test("invalidates the previous chat synchronously before a session switch is rendered", () => {
  assert.match(sessionNavigationHook, /const activeSessionKeyRef = useRef\(0\)/);
  assert.match(sessionNavigationHook, /activeSessionKeyRef\.current = nextKey;\s+setSessionKey\(nextKey\)/);
  assert.match(sessionNavigationHook, /activeSessionIdRef\.current = session\.id;\s+setNewSessionCwd\(null\)/);
  assert.doesNotMatch(sessionNavigationHook, /activeSessionIdRef\.current = selectedSession\?\.id/);
  assert.match(sessionNavigationHook, /isNavigationActive/);
  assert.match(appShell, /navigationKey=\{sessionKey\}/);
  assert.match(appShell, /isNavigationActive=\{isNavigationActive\}/);
});

test("routes session-list completion refreshes through one coordinator", () => {
  const agentEndSource = appShell.slice(
    appShell.indexOf("const handleAgentEnd = useCallback"),
    appShell.indexOf("const handleSessionListRefresh = useCallback"),
  );

  assert.doesNotMatch(agentEndSource, /setRefreshKey/);
  assert.match(agentEndSource, /setExplorerRefreshKey/);
  assert.match(appShell, /useSessionListRefreshCoordinator\(handleSessionListRefresh\)/);
  assert.equal((appShell.match(/handleSessionListRefresh/g) ?? []).length, 2);
  assert.match(appShell, /onSessionListRefresh=\{requestAgentSessionListRefresh\}/);
});
