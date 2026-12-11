import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
const appShellSource = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const runningSessionsHookSource = await readFile(new URL("../hooks/useRunningSessions.ts", import.meta.url), "utf8");
const sessionListHookSource = await readFile(new URL("../hooks/useSessionList.ts", import.meta.url), "utf8");
const projectDirectoriesHookSource = await readFile(new URL("../hooks/useProjectDirectories.ts", import.meta.url), "utf8");
const sidebarNavigationHookSource = await readFile(new URL("../hooks/useSidebarNavigation.ts", import.meta.url), "utf8");
const projectSectionSource = await readFile(new URL("./ProjectSection.tsx", import.meta.url), "utf8");

test("restores and persists the file explorer state", () => {
  assert.match(source, /setExplorerOpen\(loadExplorerOpen\(\)\)/);
  assert.match(source, /saveExplorerOpen\(nextOpen\)/);
});

test("折叠状态跟随多设备共享的侧栏偏好，不再单独写 localStorage", () => {
  assert.doesNotMatch(source, /loadCollapsedProjects|saveCollapsedProjects/);
  assert.match(source, /const \{\s*sessionOrder,[\s\S]*?collapsedProjects,\s*collapsedTopPinnedProjects,\s*collapsedTeams,\s*setCollapsedGroups,/);
});

test("点击项目文件夹只切换折叠状态，不切换工作区", () => {
  const toggle = source.slice(source.indexOf("onToggleCollapsed:"), source.indexOf("onMove: (source, target) =>"));
  assert.match(toggle, /setCollapsedGroups\("project", \[projectIdentity\], !collapsed\)/);
  assert.doesNotMatch(toggle, /commitCustomPath|setSelectedCwd|onSelectSession/);
});

test("仅在服务端列表缺失时合并已转正的当前会话", () => {
  assert.doesNotMatch(source, /optimisticSession/);
  assert.doesNotMatch(source, /setOptimisticSessions/);
  assert.match(
    source,
    /const visibleSessions = useMemo\([\s\S]*?selectedSession && !allSessions\.some\(\(session\) => session\.id === selectedSession\.id\)[\s\S]*?\? \[selectedSession, \.\.\.allSessions\][\s\S]*?: allSessions/,
  );
});

test("点会话一律交给导航层，由它决定同一会话不重开", () => {
  const handler = source.slice(
    source.indexOf("const handleSelectSessionFromList = useCallback"),
    source.indexOf("const handleNewSession = useCallback"),
  );
  // 侧栏不再自己拦掉当前会话（那会连移动端抽屉都不收），重开的判断只在 applySessionSelection。
  assert.doesNotMatch(handler, /s\.id === selectedSessionId/);
  assert.match(handler, /onSelectSession\(s, false, entryId, blockIndex\)/);
});

test("polls running sessions only while the tab is visible", () => {
  assert.match(appShellSource, /useRunningSessions\(\)/);
  assert.doesNotMatch(source, /useRunningSessions\(\)/);
  assert.doesNotMatch(runningSessionsHookSource, /new EventSource\("\/api\/agent\/running\/events"\)/);
  assert.match(runningSessionsHookSource, /fetch\("\/api\/agent\/running"/);
  assert.match(runningSessionsHookSource, /document\.visibilityState !== "visible"/);
  assert.match(runningSessionsHookSource, /document\.addEventListener\("visibilitychange", handleVisibilityChange\)/);
});

test("keeps running transitions and completion notifications outside the sidebar", () => {
  assert.match(appShellSource, /useRunningSessionTransitions\(runningSessionIds, selectedSession\?\.id \?\? null, subagentsActiveSessionIds\)/);
  assert.match(appShellSource, /useBackgroundCompletionNotifications\(/);
  assert.match(source, /runningSessionTransitions\.revision/);
  assert.doesNotMatch(source, /diffRunningSessions|onBackgroundSessionComplete|notifySession/);
});

test("refreshes Git context before one visible-tab session-list load", () => {
  const visibilitySource = source.slice(
    source.indexOf("const refreshVisibleSessions = async"),
    source.indexOf("// Persist unread markers"),
  );
  assert.ok(visibilitySource.indexOf("/api/git/context") < visibilitySource.indexOf("await loadSessions(false)"));
  assert.equal((visibilitySource.match(/loadSessions\(false\)/g) ?? []).length, 1);
});

test("会话列表并发状态由独立 hook 统一管理", () => {
  assert.match(source, /useSessionList\(\{ refreshKey, onSessionsChange \}\)/);
  assert.match(sessionListHookSource, /new LatestRequestGate\(\)/);
  assert.match(sessionListHookSource, /const generation = requestGate\.begin\(requestKey\)/);
  assert.match(sessionListHookSource, /if \(!requestGate\.isLatest\(requestKey, generation\)\) return/);
  assert.match(
    sessionListHookSource,
    /finally \{[\s\S]*?if \(requestGate\.isLatest\(requestKey, generation\)\) setLoading\(false\);[\s\S]*?requestGate\.finish\(requestKey\)/,
  );
  assert.doesNotMatch(sessionListHookSource, /showInitialLoading &&[^\n]*setLoading\(false\)/);
  assert.match(sessionListHookSource, /const commitSessions = useCallback/);
  assert.match(sessionListHookSource, /removeSessions: \(sessionIds: Iterable<string>\) => void/);
  assert.match(sessionListHookSource, /requestGateRef\.current\.invalidate\("session-list"\)/);
  assert.doesNotMatch(sessionListHookSource, /setSessions: Dispatch/);
  assert.match(source, /removeSessions\(sessions\.map\(\(session\) => session\.id\)\)/);
});

test("会话列表加载后不抢占首屏资源预取全部历史上下文", () => {
  assert.doesNotMatch(source, /for \(const session of data\.sessions\) prefetchSessionContext/);
  assert.doesNotMatch(source, /import \{[^}]*prefetchSessionContext/);
});
test("项目列表只负责编排领域数据与 ProjectSection", () => {
  assert.ok(/projectGroups\.map\(\(group\) => renderProject\(group\.path/.test(source), "项目列表应按父组编排 ProjectSection");
  assert.match(source, /const projectSessions = sessionsForProject\(visibleSessions, project\)/);
  assert.match(source, /<ProjectSection/);
  assert.match(source, /useSidebarNavigation\(allSessions, !loading && !error\)/);
  assert.match(sidebarNavigationHookSource, /useProjectDirectories\(preferences\.removeProjects\)/);
  assert.doesNotMatch(source, /function ProjectHeader|function VirtualizedSessionTree|application\/x-pi-project/);
  assert.doesNotMatch(source, /fetch\("\/api\/project-directories"/);
  assert.match(projectDirectoriesHookSource, /fetchProjectDirectories\(\)/);
  assert.match(projectDirectoriesHookSource, /addProjectDirectoryClient\(cwd\)/);
  assert.match(projectDirectoriesHookSource, /removeProjectDirectoryClient\(cwd\)/);
  assert.doesNotMatch(projectDirectoriesHookSource, /fetch\("\/api\/project-directories"/);
});

test("reopens the custom directory picker at the last successful path", () => {
  assert.match(source, /const handleCustomPathClick = useCallback\(\(\) => \{\s*setCustomPathValue\(loadLastCustomCwd\(\)\);/);
  // 目录选择器按需加载：只在打开时拉 chunk。
  assert.match(source, /<LazyDirectoryPicker[\s\S]*?initialPath=\{customPathValue \|\| undefined\}/);
  assert.doesNotMatch(source, /setCustomPathValue\(""\)/);
});

test("shows running and unread activity at project scope", () => {
  assert.match(source, /const projectActivity = useMemo/);
  assert.ok(/showProjectActivity\(activity, t\)/.test(source), "父项目应展示汇总后的运行和未读统计");
  assert.match(source, /hasOtherWorkspaceActivity/);
});


test("通知跳转会展开目标项目并让会话树执行一次定位", () => {
  assert.match(appShellSource, /locateSessionRequest=\{notificationSessionLocateRequest/);
  assert.match(source, /const targetProject = sidebarProjectPath\(targetSession\)/);
  assert.ok(/expandSidebarProject\(groups, new Set\(collapsedProjects\), path\)/.test(source), "定位应按路径身份展开实际父组与 checkout");
  assert.match(source, /openProject\(targetProject\)/);
  assert.match(projectSectionSource, /handledLocateRevisionRef\.current === request\.revision/);
  assert.match(projectSectionSource, /scroll\.scrollTo\(\{ top, behavior: "auto" \}\)/);
});

test("the favicon counts sessions that finished while the tab was hidden (#1484)", () => {
  // The rows exclude the selected session ("already looking"), which is false
  // while hidden: the badge takes those ids as a separate prop instead.
  assert.match(source, /hiddenFinishedSessionIds\?: Set<string>;/);
  assert.match(source, /countFaviconUnread\(unreadSessionIds, hiddenFinishedSessionIds\)/);
  assert.match(
    source,
    /\}, \[awaitingInputSessionIds, unreadSessionIds, hiddenFinishedSessionIds\]\);/,
  );
});

test("opening a session requests sidebar location from the shared navigation entry", async () => {
  const navigation = await readFile(new URL("../hooks/useSessionNavigation.ts", import.meta.url), "utf8");
  assert.match(navigation, /const applySessionSelection = useCallback[\s\S]*?requestSidebarLocate\(session.id\)/);
  assert.match(navigation, /const sessionCreated = useCallback[\s\S]*?requestSidebarLocate\(session.id\)/);
});

const sidebarCssSource = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");

test("导轨的定位按钮先切到会话所属视图，再交给树滚动", () => {
  assert.match(source, /const handleLocateCurrentSession = useCallback/);
  assert.match(source, /sidebar\.locateCurrent/);
  assert.match(source, /if \(targetView !== railView\) setRailView\(targetView\)/);
  assert.match(source, /setManualLocate\(\{ sessionId: target\.id, revision: Date\.now\(\) \}\)/);
});

test("通知定位同样先切视图（视图互斥挂载）", () => {
  assert.match(source, /const targetView: SidebarRailView = teamMemberSessionIds\.has\(targetSession\.id\)/);
  assert.match(source, /if \(targetView !== railView\) setRailView\(targetView\);/);
});

test("从置顶区新建会话时侧栏留在置顶：自动置顶在定位前就生效", () => {
  // 自动置顶要等会话建好后写进偏好，定位请求却和它在同一帧到达。按旧的置顶集合算会把
  // 新会话判成「项目」，侧栏于是从置顶跳到项目页（定位只处理一次，跳过去就停在那儿）。
  assert.match(source, /const pendingTopPinSessionIds = useMemo\([\s\S]*?new Set\(autoTopPinSessionIds \?\? \[\]\)/);
  assert.match(source, /const topPinnedIds = useMemo\([\s\S]*?\? topPinnedSectionIds[\s\S]*?: new Set\(\[\.\.\.topPinnedSectionIds, \.\.\.pendingTopPinSessionIds\]\)/);
  // 定位、会话归属和导轨角标共用这份置顶集合，避免角标亮到「项目」上却没有可点开的会话。
  assert.match(source, /: topPinnedIds\.has\(targetSession\.id\)/);
  assert.equal((source.match(/topPinnedSessionIds: topPinnedIds,/g) ?? []).length, 2);
});

test("侧栏红点与消息列表共用同一份消息记录", async () => {
  const railCountsSource = await readFile(new URL("../lib/sidebar-rail-counts.ts", import.meta.url), "utf8");
  assert.match(source, /const sidebarMessages = useSidebarMessages\(\{/);
  // 角标统计收在 lib/sidebar-rail-counts，数据仍来自同一份消息记录。
  assert.match(source, /buildRailCounts\(\{\s*messages: sidebarMessages\.messages,/);
  assert.match(railCountsSource, /counts\.messages\.unread = unreadMessages\.length;/);
});

test("消息行用会话当前的名字与项目，别停在建记录时的空快照", () => {
  assert.match(source, /describeLive=\{describeLiveMessageSession\}/);
  assert.match(source, /const describeLiveMessageSession = useCallback\(\(sessionId: string\) => \{/);
});

test("文件浏览器是浮出的底栏：展开不改变列表高度", () => {
  assert.doesNotMatch(source, /flex: explorerOpen \? "1 1 0" : "0 0 auto"/);
  assert.match(sidebarCssSource, /\.sidebar-panel:has\(\.sidebar-explorer-section\) \{[^}]*padding-bottom: var\(--explorer-bar-height\)/s);
  assert.match(sidebarCssSource, /\.sidebar-explorer-section \{[^}]*position: absolute;/s);
  assert.match(sidebarCssSource, /\.sidebar-explorer-section\.is-open \{[^}]*height: min\(62%, 460px\);/s);
});

test("文件浏览器底栏和聊天区底部状态条等高，两条上边框连成一条线", async () => {
  const statusBarSource = await readFile(new URL("./ExtensionStatusBar.tsx", import.meta.url), "utf8");
  const statusBarHeight = statusBarSource.match(/height: (\d+), padding: "0 10px"/);
  assert.ok(statusBarHeight, "状态条应在内联样式里写死高度");
  // 两条底栏并排，高度不一致时上边框会错开几像素。
  assert.match(
    sidebarCssSource,
    new RegExp(`--explorer-bar-height: ${statusBarHeight[1]}px`),
    "文件浏览器底栏高度必须跟随状态条高度",
  );
});

test("消息视图导轨只显示未读与等待，不显示运行中转圈", async () => {
  const railCountsSource = await readFile(new URL("../lib/sidebar-rail-counts.ts", import.meta.url), "utf8");
  // 消息视图：红点是未读消息条数，运行中转圈只落在置顶 / 团队 / 项目上。
  assert.match(railCountsSource, /counts\.messages\.unread = unreadMessages\.length;/);
  assert.doesNotMatch(railCountsSource, /counts\.messages\.running = true/);
  assert.match(railCountsSource, /counts\[resolveSessionBucket\(sessionId, input\)\]\.running = true;/);
});

test("会话只归一个分组：置顶优先于团队与项目", async () => {
  const railCountsSource = await readFile(new URL("../lib/sidebar-rail-counts.ts", import.meta.url), "utf8");
  assert.match(railCountsSource, /if \(input\.pinnedSessionIds\.has\(sessionId\) \|\| input\.topPinnedSessionIds\.has\(sessionId\)\) return "pinned";/);
  assert.match(railCountsSource, /if \(input\.teamSessionIds\.has\(sessionId\)\) return "teams";/);
  // 分组红点是未读会话数（按会话去重），不是消息条数。
  assert.match(railCountsSource, /const unreadSessions = new Set\(unreadMessages\.map\(\(message\) => message\.sessionId\)\);/);
});

test("侧栏配色按参考稿覆盖，只作用在侧栏容器上", () => {
  assert.match(sidebarCssSource, /\[data-theme="light"\] \.sidebar-container \{[^}]*--bg-panel: #f5f6f8;/s);
  // 只认 data-theme 精确值：html.dark 会把 zenburn / contrast-dark 等深色主题一起刷成参考稿深灰。
  assert.match(sidebarCssSource, /\[data-theme="dark"\] \.sidebar-container \{[^}]*--bg-panel: #16161a;/s);
  assert.doesNotMatch(sidebarCssSource, /html\.dark \.sidebar-container/);
  // 其他主题回退到主题自己的颜色。
  assert.match(sidebarCssSource, /--session-selected-bg: var\(--bg-selected\);/);
  assert.match(sidebarCssSource, /--session-selected-text: #1d4ed8;/);
});

test("等待回答时也写已读回执：另一台设备看过，这边的黄点消息才会跟着清", () => {
  // 停在「等你回答」上仍算运行中，回执必须放行，否则跨设备打开它永远不产生 readAt。
  assert.match(source, /awaitingInputSessionIds\.has\(selectedSessionId\),/);
  assert.match(appShellSource, /getServerNow=\{getServerNow\}/);
  // 服务端时钟由运行态轮询带回的 serverNow 估算：消息时间要和 readAt 同域。
  assert.match(appShellSource, /getServerNow \} = useRunningSessions\(\);/);
  assert.match(runningSessionsHookSource, /const getServerNow = useCallback\(/);
  assert.match(runningSessionsHookSource, /serverClockRef\.current = \{ at: data\.serverNow, local: Date\.now\(\) \};/);
});
