import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { samePortablePath } from "../lib/path-equality.ts";
import { DEFAULT_PENDING_NEW_SESSION_CONTROL, reducePendingNewSession } from "../lib/pending-new-session.ts";

const source = await readFile(new URL("./useSessionNavigation.ts", import.meta.url), "utf8");

function sliceBlock(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(start, -1, `start marker not found: ${startMarker}`);
  assert.notEqual(end, -1, `end marker not found: ${endMarker}`);
  return source.slice(start, end);
}

function createHarness() {
  const requests = new Map();
  const autoTopPinned = [];
  const mirrored = new Map();
  const tabOpenWrites = [];
  const context = vm.createContext({
    draftTopPinIntentRef: { current: { topPin: false, consumed: false } },
    initialDraftTopPinCwdRef: { current: null },
    samePortablePath,
    activeSessionKeyRef: { current: 0 },
    activeSessionIdRef: { current: null },
    newSessionCwdRef: { current: null },
    suppressCwdBumpRef: { current: false },
    pendingNewSessions: new Map(),
    DEFAULT_PENDING_NEW_SESSION_CONTROL,
    reducePendingNewSession,
    latestPendingNewSessionControl: (cwd) => mirrored.get(cwd) ?? null,
    mirrorPendingNewSessionControl: (cwd, control) => { mirrored.set(cwd, control); },
    clearPendingNewSessionControl: (cwd) => { mirrored.delete(cwd); },
    invalidateWorkspaceRestore() {},
    invalidateNotificationNavigation() {},
    router: { replace() {} },
    setSelectedSession(value) {
      context.selected = typeof value === "function" ? value(context.selected) : value;
    },
    setPendingNewSessions() {},
    setNotificationSessionLocateRequest(request) { context.locateRequest = request; },
    locateRequest: { sessionId: "previous", revision: 1 },
    setNewSessionCwd(value) {
      context.newSessionCwdRef.current = typeof value === "function" ? value(context.newSessionCwdRef.current) : value;
    },
    setTabOpenNewSession(cwd, storage, options) {
      tabOpenWrites.push({ cwd, topPinOnCreate: options?.topPinOnCreate === true });
    },
    setTabOpenSession() {},
    bumpSessionKey() { context.activeSessionKeyRef.current += 1; },
    resetSessionViews() {},
    isMobile: false,
    onMobileSelect() {},
    clearDraft() {},
    releaseNewSessionMaterialization() {},
    requestSidebarLocate() {},
    onRefresh() {},
    fetch(url) {
      const id = new URL(url, "http://localhost").searchParams.get("id");
      return new Promise(resolve => requests.set(id, resolve));
    },
    replaceSessionUrl() {},
    selectedByReceipt: [],
    applySessionSelection(session) { context.selectedByReceipt.push(session.id); },
    onAutoTopPinSession: (sessionId) => autoTopPinned.push(sessionId),
    window: {
      location: { href: "http://localhost:30141/" },
      history: { state: null, replaceState() {} },
    },
    URL,
    useCallback: (callback) => callback,
  });

  const body = [
    sliceBlock("  const hydrateSelectedSession = useCallback", "  const requestSidebarLocate = useCallback"),
    sliceBlock("  const newSession = useCallback", "  const sessionDeleted = useCallback"),
    sliceBlock("  const dispatchPending = useCallback", "  const restoreWorkspaceContext = useCallback"),
  ].join("\n");

  const api = vm.runInContext(
    stripTypeScriptTypes(`${body}
      ({ sessionForked, newSession, sessionCreated, sessionCreatedInBackground, dispatchPending, beginInitialCwd, markInitialDraftTopPin, updateDraftCwd, leaveWorkspace });
    `),
    context,
  );
  const session = (id, cwd = "/repo") => ({
    id, path: `/${id}.jsonl`, cwd, created: "", modified: "", messageCount: 1, firstMessage: "hi",
  });
  return {
    ...api,
    selected: () => context.selected,
    autoTopPinned,
    selectedByReceipt: context.selectedByReceipt,
    pendingLocate: () => context.locateRequest,
    tabOpenWrites,
    // ChatWindow 在挂载那一帧捕获的稳定意图对象；之后新建的草稿不会改写它。
    captureIntent: () => context.draftTopPinIntentRef.current,
    session,
    async respond(id, full) {
      assert.ok(requests.has(id), `缺少会话请求 ${id}`);
      requests.get(id)({ ok: true, json: async () => ({ sessions: [full] }) });
      // 等待 fetch 和 JSON 解析的回调全部执行。
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

test("分叉只返回新 ID 时，等待详情期间不沿用源文件路径", () => {
  const h = createHarness();
  h.sessionForked("parent", h.session("parent"));
  assert.equal(h.selected().path, "/parent.jsonl");
  h.sessionForked("child");
  assert.equal(h.selected().id, "child");
  assert.equal(h.selected().path, "");
});

test("普通分叉继承项目时，异步查询只补新文件路径，已有路径和其他会话不受影响", async () => {
  const h = createHarness();
  const parent = { ...h.session("parent"), projectRoot: "/repo", name: "当前标题" };
  h.sessionForked("parent", parent);
  await h.respond("parent", { ...parent, path: "/stale.jsonl" });
  assert.equal(h.selected(), parent);
  h.sessionForked("child");
  const pending = h.selected();
  assert.equal(pending.path, "");
  await h.respond("child", { ...h.session("child"), name: "过期标题" });
  assert.deepEqual({ ...h.selected() }, { ...pending, path: "/child.jsonl" });

  h.sessionForked("late");
  h.sessionForked("next");
  const next = h.selected();
  await h.respond("late", h.session("late"));
  assert.equal(h.selected(), next);
  await h.respond("next", { ...h.session("next"), path: "" });
  assert.equal(h.selected(), next);
});

test("从置顶分组发起新建后，前台创建完成自动置顶并只消费一次", () => {
  const harness = createHarness();
  harness.newSession("/repo", "/repo", { topPinOnCreate: true });
  assert.equal(harness.pendingLocate(), null, "新建时作废上一条还在等待偏好的定位");
  const intent = harness.captureIntent();
  harness.dispatchPending("/repo", { type: "START" });
  harness.dispatchPending("/repo", { type: "RUNTIME_CREATED", sessionId: "s1" });
  harness.sessionCreated(harness.session("s1"), undefined, intent);
  assert.deepEqual(harness.autoTopPinned, ["s1"]);
  assert.deepEqual(harness.tabOpenWrites.at(-1), { cwd: "/repo", topPinOnCreate: true });

  // 同一份旧回调整理一次以上也不再重复置顶。
  harness.sessionCreated(harness.session("s1"), undefined, intent);
  assert.deepEqual(harness.autoTopPinned, ["s1"]);

  // 后续同目录普通创建拿的是新对象，不会继承旧意图。
  harness.newSession("/repo", "/repo");
  const normalIntent = harness.captureIntent();
  harness.dispatchPending("/repo", { type: "START" });
  harness.dispatchPending("/repo", { type: "RUNTIME_CREATED", sessionId: "s2" });
  harness.sessionCreated(harness.session("s2"), undefined, normalIntent);
  assert.deepEqual(harness.autoTopPinned, ["s1"]);
  assert.deepEqual(harness.tabOpenWrites.at(-1), { cwd: "/repo", topPinOnCreate: false });
});

test("从置顶分组发起新建后切走，后台创建完成仍自动置顶", () => {
  const harness = createHarness();
  harness.newSession("/repo", "/repo", { topPinOnCreate: true });
  const intent = harness.captureIntent();
  harness.sessionCreatedInBackground(harness.session("s-bg"), intent);
  assert.deepEqual(harness.autoTopPinned, ["s-bg"]);
});

test("普通首发迟到时不把同目录的置顶新建拉回项目，回到原草稿时仍可进入", () => {
  const harness = createHarness();
  harness.newSession("/repo", "/repo");
  const original = harness.captureIntent();
  harness.newSession("/repo", "/repo", { topPinOnCreate: true });
  const pinned = harness.captureIntent();
  harness.sessionCreatedInBackground(harness.session("normal"), original);
  assert.deepEqual(harness.selectedByReceipt, []);
  harness.sessionCreatedInBackground(harness.session("pinned"), pinned);
  assert.deepEqual(harness.selectedByReceipt, ["pinned"]);
  assert.deepEqual(harness.autoTopPinned, ["pinned"]);
});
test("置顶首发等待期间点击同目录普通新建，旧回调只用旧意图且后续普通创建不置顶", () => {
  const harness = createHarness();
  harness.newSession("/repo", "/repo", { topPinOnCreate: true });
  const pinnedIntent = harness.captureIntent();

  // 旧草稿还没返回时点同目录普通新建，它会拿到一份新的普通意图。
  harness.newSession("/repo", "/repo");
  const normalIntent = harness.captureIntent();
  assert.notEqual(normalIntent, pinnedIntent);

  harness.sessionCreatedInBackground(harness.session("s-pinned-bg"), pinnedIntent);
  assert.deepEqual(harness.autoTopPinned, ["s-pinned-bg"]);
  assert.deepEqual(harness.selectedByReceipt, [], "后台回执不能把当前普通新建切回置顶");

  harness.sessionCreated(harness.session("s-normal"), undefined, normalIntent);
  assert.deepEqual(harness.autoTopPinned, ["s-pinned-bg"]);
});

test("置顶草稿等切模时点同目录普通新建，旧回调仍置顶而普通回调不受污染", () => {
  const harness = createHarness();
  harness.newSession("/repo", "/repo", { topPinOnCreate: true });
  const pinnedIntent = harness.captureIntent();

  // 模拟旧草稿卡在 awaitDraftModelSwitch：期间又点普通新建并先完成。
  harness.newSession("/repo", "/repo");
  const normalIntent = harness.captureIntent();
  harness.sessionCreated(harness.session("s-normal-first"), undefined, normalIntent);
  assert.deepEqual(harness.autoTopPinned, []);

  // 切模结束后旧草稿按挂载时捕获的意图完成，仍应置顶。
  harness.sessionCreatedInBackground(harness.session("s-pinned-late"), pinnedIntent);
  assert.deepEqual(harness.autoTopPinned, ["s-pinned-late"]);
});

for (const originalFirst of [true, false]) test(`置顶新建后切工作树，${originalFirst ? "原目录" : "新工作树"}先完成时两个会话各置顶一次`, () => {
  const harness = createHarness();
  harness.newSession("/repo", "/repo", { topPinOnCreate: true });
  const original = harness.captureIntent();
  harness.updateDraftCwd("/repo-worktree");
  const next = harness.captureIntent();
  assert.deepEqual(harness.tabOpenWrites.at(-1), { cwd: "/repo-worktree", topPinOnCreate: true });

  const finishOriginal = () => harness.sessionCreatedInBackground(harness.session("original"), original);
  const finishNext = () => harness.sessionCreated(harness.session("worktree", "/repo-worktree"), undefined, next);
  if (originalFirst) finishOriginal();
  finishNext();
  if (!originalFirst) finishOriginal();
  // 首发请求的重复回执也只消费各自的置顶一次。
  finishOriginal();
  finishNext();
  assert.deepEqual(harness.autoTopPinned, originalFirst ? ["original", "worktree"] : ["worktree", "original"]);
  assert.deepEqual(harness.selectedByReceipt, [], "原目录的后台回执不能把用户拉回去");
});

test("切到另一项目的空白页不继承原置顶意图，旧的后台回执仍置顶", () => {
  const harness = createHarness();
  harness.newSession("/repo", "/repo", { topPinOnCreate: true });
  const original = harness.captureIntent();
  harness.leaveWorkspace("/other");
  harness.sessionCreated(harness.session("other", "/other"), undefined, harness.captureIntent());
  assert.deepEqual(harness.autoTopPinned, []);
  harness.sessionCreatedInBackground(harness.session("original"), original);
  assert.deepEqual(harness.autoTopPinned, ["original"]);
});
test("普通草稿切换 worktree 不会继承同目录旧的置顶意图", () => {
  const harness = createHarness();
  harness.newSession("/repo", "/repo", { topPinOnCreate: true });
  harness.newSession("/repo", "/repo");
  harness.updateDraftCwd("/repo-worktree");
  assert.deepEqual(harness.tabOpenWrites.at(-1), { cwd: "/repo-worktree", topPinOnCreate: false });

  harness.sessionCreated(harness.session("s-normal-wt", "/repo-worktree"), undefined, harness.captureIntent());
  assert.deepEqual(harness.autoTopPinned, []);
});

test("首帧旧闭包用普通 options 调 beginInitialCwd 时仍保留布局阶段记下的置顶意图", () => {
  const harness = createHarness();
  // useLayoutEffect 先记目录，随后首帧的 cwd 校验 effect 可能还拿着没有 pin 的旧值。
  harness.markInitialDraftTopPin("/repo/");
  harness.beginInitialCwd("/repo");
  assert.deepEqual(harness.tabOpenWrites.at(-1), { cwd: "/repo", topPinOnCreate: true });
  const intent = harness.captureIntent();
  assert.equal(intent.topPin, true);
  harness.sessionCreated(harness.session("s-stale-closure"), undefined, intent);
  assert.deepEqual(harness.autoTopPinned, ["s-stale-closure"]);
});

test("刷新恢复的置顶草稿也按挂载时捕获的意图创建", () => {
  const harness = createHarness();
  harness.beginInitialCwd("/repo", { topPinOnCreate: true });
  assert.deepEqual(harness.tabOpenWrites.at(-1), { cwd: "/repo", topPinOnCreate: true });
  const intent = harness.captureIntent();
  harness.dispatchPending("/repo", { type: "START" });
  harness.dispatchPending("/repo", { type: "RUNTIME_CREATED", sessionId: "s-restored" });
  harness.sessionCreated(harness.session("s-restored"), undefined, intent);
  assert.deepEqual(harness.autoTopPinned, ["s-restored"]);
});
