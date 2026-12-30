import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import test from "node:test";

const { startRpcSession } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./rpc-manager.ts");

test("RPC refuses a malformed subagent resource snapshot instead of reopening it as normal", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-corrupt-subagent-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  try {
    for (const parentSessionId of ["parent", null]) {
      const manager = SessionManager.create(root, sessionDir);
      manager.appendMessage({ role: "user", content: "delegated task", timestamp: Date.now() });
      manager.appendCustomEntry("pi-web:subagent", {
        version: 1,
        parentSessionId,
        parentSessionPath: "/tmp/parent.jsonl",
        parentToolCallId: "call",
        profile: "general-purpose",
        description: "corrupt",
        task: "task",
        runInBackground: false,
        createdAt: new Date().toISOString(),
        resourceSnapshot: {
          version: 1,
          appendSystemPrompt: [],
          tools: "read",
          loadSkills: false,
          loadExtensions: false,
        },
      });
      await assert.rejects(
        startRpcSession(manager.getSessionId(), manager.getSessionFile(), undefined),
        /Invalid subagent resource snapshot/,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("get_tools preserves the SDK tool definition fields", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const getToolsSource = source.slice(
    source.indexOf('case "get_tools"'),
    source.indexOf('case "get_commands"'),
  );

  assert.match(getToolsSource, /\.getAllTools\(\)/);
  assert.match(getToolsSource, /\.\.\.t,/);
  assert.match(getToolsSource, /active: active\.has\(t\.name\)/);
});

test("RPC session startup preloads extension-registered providers before restoring models", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  assert.match(startupSource, /createAgentSessionServices\(/);
  assert.match(startupSource, /createAgentSessionFromServices\(/);
  assert.doesNotMatch(startupSource, /await createAgentSession\(/);
});

test("only normal sessions load the codemode, tool-search, and mcp built-ins", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  assert.match(
    startupSource,
    /const builtins = subagentResources \|\| chatOnly \|\| sideChatTools\s*\? undefined\s*: await createPiWebBuiltinExtensions\(\{ agentDir \}\);/,
  );
  // Spread only into the normal-session factories, after the chat-only and subagent branches.
  assert.equal(startupSource.match(/\.\.\.\(builtins\?\.extensions \?\? \[\]\)/g)?.length, 1);
  assert.ok(
    startupSource.indexOf("...(builtins?.extensions") > startupSource.indexOf("CHAT_ONLY_RESOURCE_LOADER_OPTIONS, extensionFactories"),
  );
  // The Read-only policy for MCP tools rides along with the MCP extension.
  assert.match(startupSource, /\.\.\.\(builtins\?\.extensions \?\? \[\]\),\s*createReadOnlyMcpPolicyExtension\(\),/);
  // The wrapper connects the host's servers before a prompt starts a run.
  assert.match(startupSource, /const mcpHost = builtins\?\.mcpHost \?\? subagentMcp\?\.mcpHost;[\s\S]*?\.\.\.\(mcpHost \? \{ mcpHost \} : \{\}\),/);
});

test("built-in subagents persist their selected resource policy", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const subagentSource = await readFile(new URL("./subagent-runtime.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  assert.match(subagentSource, /SessionManager\.create\(parent\.cwd, undefined, \{ parentSession: parent\.sessionFile \}\)/);
  assert.match(subagentSource, /appendCustomEntry\(SUBAGENT_META_TYPE/);
  assert.match(subagentSource, /appendCustomEntry\(SUBAGENT_RESULT_TYPE/);
  assert.match(subagentSource, /dependencies\.registerSession\(inner, \{/);
  assert.match(subagentSource, /const baseExtensionLoaderOptions = subagentExtensionLoaderOptions\(\s*\{ \.\.\.profile, mcp: mcpEnabled \}/);
  assert.match(subagentSource, /resourceLoaderOptions: \{\s*\.\.\.baseExtensionLoaderOptions,/);
  assert.match(subagentSource, /loadSkills: profile\.loadSkills/);
  assert.match(subagentSource, /\.\.\.subagentToolOptions\(\{ tools: activeTools, allExtensionTools, mcp: mcpEnabled \}\)/);
  assert.match(subagentSource, /withSubagentExtensionTools\(profile\.tools, extensionToolNames\)/);
  assert.match(subagentSource, /resourceSnapshot:/);
  assert.match(startupSource, /readSubagentSessionResources\(/);
  assert.match(startupSource, /resourceLoaderOptions: subagentResources/);
  assert.match(startupSource, /appendSystemPrompt: subagentResources\.appendSystemPrompt/);
  assert.match(startupSource, /const subagentBaseLoaderOptions = subagentResources\s*\? subagentExtensionLoaderOptions\(subagentResources/);
  assert.match(startupSource, /resourceLoaderOptions: subagentResources\s*\? \{\s*\.\.\.subagentBaseLoaderOptions,/);
  assert.match(startupSource, /\.\.\.subagentProjectCommandExtensions,/);
  assert.match(startupSource, /extensionsOverride: subagentExtensionsOverride/);
  assert.match(startupSource, /loadSkills: subagentResources\.loadSkills/);
  assert.match(startupSource, /\? subagentToolOptions\(subagentResources\)/);
  assert.match(source, /createSubagentController\(/);
  // 子代理 wrapper 必须带这个标志，否则新建的子代理运行期间重启会留下独立的恢复记录。
  const subagentControllerSource = source.slice(
    source.indexOf("const SUBAGENT_CONTROLLER"),
    source.indexOf("registerRpcWrapper(wrapper)", source.indexOf("const SUBAGENT_CONTROLLER")),
  );
  assert.match(subagentControllerSource, /subagentSession: true/);
  assert.match(source, /suppressCompletionNotifications: true/);
  assert.match(source, /suppressCompletionNotifications: Boolean\(subagentResources\)/);
  assert.match(startupSource, /createSubagentExtension\([\s\S]*?SUBAGENT_CONTROLLER\.extensionRuntime,[\s\S]*?\(\) => listSubagentProfiles\(sessionCwd\),[\s\S]*?isBuiltInSubagentsEnabled/);
  assert.match(startupSource, /preferPiWebSubagentExtension\(base\)/);
});

test("running snapshots expose sessions with suppressed completion notifications", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const runningRouteSource = await readFile(new URL("../app/api/agent/running/route.ts", import.meta.url), "utf8");
  const sessionsRouteSource = await readFile(new URL("../app/api/sessions/route.ts", import.meta.url), "utf8");
  const snapshotSource = source.slice(
    source.indexOf("export function getCompletionNotificationSuppressedRpcSessionIds"),
    source.indexOf("// ----------------------------------------------------------------------------", source.indexOf("export function getCompletionNotificationSuppressedRpcSessionIds")),
  );

  assert.match(snapshotSource, /session\.isRunning\(\) && session\.hasSuppressedCompletionNotifications\(\)/);
  assert.match(runningRouteSource, /completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds\(\)/);
  assert.match(sessionsRouteSource, /completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds\(\)/);
});

test("子代理交互只发给自己的窗口，主会话交互仍发布全局提醒", async (t) => {
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { AgentSessionWrapper, getSubagentRpcSessionIds } = await jiti.import("./rpc-manager.ts");
  const { subscribeAttentionEvents } = await jiti.import("./attention-events.ts");
  const alerts = [];
  const local = [];
  t.after(subscribeAttentionEvents((event) => alerts.push(event.sessionId)));
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map();
  t.after(() => { globalThis.__piSessions = previous; });
  for (const id of ["parent", "child"]) {
    const wrapper = new AgentSessionWrapper({
      sessionId: id, sessionManager: { getCwd: () => process.cwd(), getEntries: () => [] },
      agent: { state: {} }, extensionRunner: {}, dispose() {},
    }, new Set(), "test", { subagentSession: id === "child" });
    t.after(() => wrapper.destroy());
    globalThis.__piSessions.set(id, wrapper);
    wrapper.onEvent((event) => local.push(event.id));
    wrapper.emitEvent({ type: "extension_ui_request", method: "select", id, title: "选择", options: ["是", "否"] });
  }
  assert.deepEqual(getSubagentRpcSessionIds(), ["child"]);
  assert.deepEqual(local, ["parent", "child"]);
  assert.deepEqual(alerts, ["parent"]);
});

test("awaiting-input snapshots expose the running sessions parked on a blocking dialog", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const runningRouteSource = await readFile(new URL("../app/api/agent/running/route.ts", import.meta.url), "utf8");
  const sessionsRouteSource = await readFile(new URL("../app/api/sessions/route.ts", import.meta.url), "utf8");
  const wrapperSource = source.slice(
    source.indexOf("isAwaitingInput()"),
    source.indexOf("evictIfDiskAhead", source.indexOf("isAwaitingInput()")),
  );
  const snapshotSource = source.slice(
    source.indexOf("export function getAwaitingInputRpcSessionIds"),
    source.indexOf("export function getCompletionNotificationSuppressedRpcSessionIds"),
  );

  // A parked run is still running; only the methods the TUI waits on count, so a
  // notify or a status update never reads as awaiting input.
  assert.match(wrapperSource, /return this\.isRunning\(\) && this\.hasBlockingUiRequest\(\);/);
  assert.match(wrapperSource, /for \(const request of this\.pendingUiRequests\.values\(\)\) \{\s*if \(isBlockingExtensionUiRequest\(request as unknown as ExtensionUiRequest\)\) return true;/);
  assert.match(snapshotSource, /if \(session\.isAwaitingInput\(\)\) ids\.add\(session\.sessionId \|\| sessionId\)/);
  // The sidebar's badge and its session-list fallback read the same poll.
  assert.match(runningRouteSource, /awaitingInputSessionIds: getAwaitingInputRpcSessionIds\(\)/);
  assert.match(sessionsRouteSource, /awaitingInputSessionIds: getAwaitingInputRpcSessionIds\(\)/g);
});

test("RPC session startup resolves and passes the SDK-native enabled model scope", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));
  const resolveIndex = startupSource.indexOf("resolveVisibleModels(");
  const createIndex = startupSource.indexOf("createAgentSessionFromServices(");

  assert.ok(resolveIndex >= 0);
  assert.ok(createIndex > resolveIndex);
  assert.match(startupSource, /selectInitialModelScope\(/);
  assert.match(startupSource, /scopedModels: \[\.\.\.scope\.scopedModels\]/);
  assert.match(startupSource, /model: startupModel/);
  assert.match(startupSource, /const startupThinkingLevel = hasExistingMessages\s*\?\s*undefined\s*:/);
  assert.match(startupSource, /thinkingLevel: startupThinkingLevel/);
  assert.match(startupSource, /initial\.thinkingLevel/);
});

test("RPC session startup treats only sessions with messages as continuing", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  assert.match(
    startupSource,
    /const hasExistingMessages = branch\.some\(\(entry\) => entry\.type === "message" && entry\.message\.role !== "system"\)/,
  );
  assert.match(startupSource, /const initial = hasExistingMessages/);
  assert.doesNotMatch(startupSource, /const initial = sessionFile/);
  assert.doesNotMatch(startupSource, /sessionManager\.buildSessionContext\(\)/);
});

test("RPC session startup opens an existing session file only once and trusts its cwd", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));
  const routeSource = await readFile(new URL("../app/api/agent/[id]/route.ts", import.meta.url), "utf8");
  const eventRouteSource = await readFile(new URL("../app/api/agent/[id]/events/route.ts", import.meta.url), "utf8");
  const autoNameRouteSource = await readFile(new URL("../app/api/sessions/[id]/auto-name/route.ts", import.meta.url), "utf8");

  assert.equal((startupSource.match(/openRuntimeSessionManager\(/g) ?? []).length, 1);
  assert.match(startupSource, /const sessionCwd = sessionManager\.getCwd\(\)/);
  assert.match(startupSource, /projectTrustReloadOptions\(sessionCwd, agentDir\)/);
  assert.match(startupSource, /cwd: sessionCwd/);
  for (const route of [routeSource, eventRouteSource, autoNameRouteSource]) {
    assert.doesNotMatch(route, /SessionManager\.open\(/);
  }
});

test("RPC wrapper avoids per-chunk idle and running-state maintenance", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startSource = source.slice(
    source.indexOf("  start(): void"),
    source.indexOf("  setForceEmptySystemPrompt"),
  );
  const notifySource = source.slice(
    source.indexOf("export function notifyRunningChange"),
    source.indexOf("export async function startRpcSession"),
  );

  assert.match(startSource, /IDLE_RESET_EVENT_TYPES\.has\(event\.type\)/);
  assert.match(startSource, /RUNNING_STATE_EVENT_TYPES\.has\(event\.type\)/);
  assert.doesNotMatch(startSource, /subscribe\(\(event: AgentEvent\) => \{\s*this\.resetIdleTimer\(\)/);
  assert.match(notifySource, /if \(listeners\.size === 0\)/);
  assert.match(notifySource, /lastRunningSnapshot = ""/);
});

test("RPC snapshot distinguishes wrapper lifetime from busy execution", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const snapshotSource = source.slice(
    source.indexOf("export async function getRpcSessionSnapshot"),
    source.indexOf("export function hasBusyRpcSessionForCwd"),
  );

  assert.match(snapshotSource, /return \{ alive: false, busy: false \}/);
  assert.match(snapshotSource, /alive: true, busy: session\.isRunning\(\), state/);
});
test("normal teardown paths remain graceful while fork keeps the source wrapper alive", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const deleteRouteSource = await readFile(new URL("../app/api/sessions/[id]/route.ts", import.meta.url), "utf8");
  const deleteServiceSource = await readFile(new URL("./session-delete.ts", import.meta.url), "utf8");
  const trustRouteSource = await readFile(new URL("../app/api/project-trust/route.ts", import.meta.url), "utf8");
  const idleSource = source.slice(
    source.indexOf("  private resetIdleTimer"),
    source.indexOf("  private persistBashOnlySession"),
  );
  const forkSource = source.slice(
    source.indexOf('case "fork"'),
    source.indexOf('case "navigate_tree"'),
  );

  assert.match(idleSource, /this\.shutdown\(\)/);
  assert.match(forkSource, /forkPlanFor\(sessionManager\.getBranch\([^)]*\)\)/);
  assert.match(forkSource, /createForkedSession\(currentSessionFile, entryId, \{ entries, \.\.\.plan \}\)/);
  assert.doesNotMatch(forkSource, /shutdown\(/);
  assert.ok(deleteRouteSource.includes("await deleteOrArchiveSession(id, mode)"), "会话路由应委托统一删除服务");
  assert.ok(deleteServiceSource.includes("await live.shutdown()"), "删除服务必须正常关闭存活会话");
  assert.match(trustRouteSource, /await destroyRpcSessionsForCwd\(result\.cwd\)/);
});

test("clone uses the independent atomic file service and keeps the source wrapper alive", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const cloneSource = source.slice(source.indexOf('case "clone"'), source.indexOf('case "navigate_tree"'));
  assert.match(cloneSource, /createClonedSession\(currentSessionFile, leafId, \{ entries, \.\.\.plan \}\)/);
  assert.doesNotMatch(cloneSource, /shutdown\(/);
});

test("quoted branches use the independent atomic file service", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const forkSource = source.slice(source.indexOf('case "fork_branch"'), source.indexOf('case "clone"'));
  assert.match(forkSource, /selectedEntry\.message\.role !== "assistant"/);
  assert.match(forkSource, /forkPlanFor\(sessionManager\.getBranch\([^)]*\)\)/);
  assert.match(forkSource, /createForkedSession\(currentSessionFile, entryId, \{ entries, \.\.\.plan \}\)/);
  assert.doesNotMatch(forkSource, /createBranchedSession|SessionManager\.open/);
});

const { AgentSessionWrapper } = await createJiti(import.meta.url).import("./rpc-manager.ts");

test("fork_branch copies the selected assistant entry without replacing the source session", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-quoted-branch-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "source prompt", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "selected response" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const selectedEntryId = manager.getLeafId();
  const sourceFile = manager.getSessionFile();
  let forkedFile;
  let disposed = false;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: {},
    agent: { state: {} },
    dispose() { disposed = true; },
  });

  try {
    const result = await wrapper.send({ type: "fork_branch", entryId: selectedEntryId });
    const sessions = await SessionManager.list(root, sessionDir);
    const forkedInfo = sessions.find((session) => session.id === result.newSessionId);
    assert.ok(forkedInfo);
    forkedFile = forkedInfo.path;
    assert.equal(SessionManager.open(forkedFile, sessionDir).getLeafId(), selectedEntryId);
    assert.equal(manager.getLeafId(), selectedEntryId);
    assert.equal(disposed, false);
  } finally {
    wrapper.destroy();
    if (forkedFile) await unlink(forkedFile);
    if (sourceFile) await unlink(sourceFile);
    await rmdir(sessionDir);
    await rmdir(root);
  }
});

test("fork before the first message persists a reopenable message-free child session", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-root-fork-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  const settingsEntryId = manager.appendModelChange("test", "test-model");
  const firstEntryId = manager.appendMessage({ role: "user", content: "source prompt", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "source response" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const sourceFile = manager.getSessionFile();
  let forkedFile;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: { emit: async () => {} },
    agent: { state: {} },
    dispose() {},
  });

  try {
    const result = await wrapper.send({ type: "fork", entryId: firstEntryId });
    const sessions = await SessionManager.list(root, sessionDir);
    const forkedInfo = sessions.find((session) => session.id === result.newSessionId);
    assert.ok(forkedInfo);
    forkedFile = forkedInfo.path;

    const forked = SessionManager.open(forkedFile, sessionDir);
    assert.equal(forked.getHeader().parentSession, sourceFile);
    assert.equal(forked.getLeafId(), settingsEntryId);
    assert.deepEqual(forked.getEntries(), [manager.getEntry(settingsEntryId)]);
  } finally {
    wrapper.destroy();
    if (forkedFile) await unlink(forkedFile);
    if (sourceFile) await unlink(sourceFile);
    await rmdir(sessionDir);
    await rmdir(root);
  }
});

function assistantFixture(text) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

test("fork and fork_branch copy finished entries while the source keeps running", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-running-fork-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  const firstUserId = manager.appendMessage({ role: "user", content: "first prompt", timestamp: Date.now() });
  const firstAssistantId = manager.appendMessage(assistantFixture("first response"));
  // The turn the agent is still running: its user message is already on disk.
  const runningUserId = manager.appendMessage({ role: "user", content: "running prompt", timestamp: Date.now() });
  const sourceFile = manager.getSessionFile();
  const sourceBefore = await readFile(sourceFile, "utf8");
  const forkedFiles = [];
  let disposed = false;
  let shutdownEvents = 0;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: true,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: { emit: async () => { shutdownEvents += 1; } },
    agent: { state: {} },
    dispose() { disposed = true; },
  });

  try {
    const forked = await wrapper.send({ type: "fork", entryId: runningUserId });
    const branched = await wrapper.send({ type: "fork_branch", entryId: firstAssistantId });
    const sessions = await SessionManager.list(root, sessionDir);
    for (const result of [forked, branched]) {
      const info = sessions.find((session) => session.id === result.newSessionId);
      assert.ok(info);
      forkedFiles.push(info.path);
      const child = SessionManager.open(info.path, sessionDir);
      assert.equal(child.getHeader().parentSession, sourceFile);
      assert.equal(child.getLeafId(), firstAssistantId);
      assert.deepEqual(child.getEntries().map((entry) => entry.id), [firstUserId, firstAssistantId]);
    }

    assert.equal(wrapper.isAlive(), true);
    assert.equal(disposed, false);
    assert.equal(shutdownEvents, 0);
    assert.equal(manager.getLeafId(), runningUserId);
    assert.equal(await readFile(sourceFile, "utf8"), sourceBefore);
  } finally {
    wrapper.destroy();
    for (const file of forkedFiles) await unlink(file);
    await unlink(sourceFile);
    await rmdir(sessionDir);
    await rmdir(root);
  }
});

test("fork refuses a running shell command and a source not yet written to disk", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-unsaved-fork-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendModelChange("test", "test-model");
  // pi 0.99 writes the file at the first user message. Remove it to exercise
  // the missing-on-disk error without relying on the old flush behavior.
  const userId = manager.appendMessage({ role: "user", content: "first prompt", timestamp: Date.now() });
  const sourceFile = manager.getSessionFile();
  await unlink(sourceFile);
  const inner = {
    sessionId: manager.getSessionId(),
    sessionFile: manager.getSessionFile(),
    sessionManager: manager,
    isStreaming: true,
    isCompacting: false,
    isBashRunning: true,
    abortBash() {},
    extensionRunner: {},
    agent: { state: {} },
    dispose() {},
  };
  const wrapper = new AgentSessionWrapper(inner);

  try {
    await assert.rejects(
      wrapper.send({ type: "fork", entryId: userId }),
      /Cannot fork while a shell command is running/,
    );
    await assert.rejects(
      wrapper.send({ type: "fork_branch", entryId: userId }),
      /Cannot fork while a shell command is running/,
    );

    inner.isBashRunning = false;
    await assert.rejects(
      wrapper.send({ type: "fork", entryId: userId }),
      /has not been saved yet/,
    );
    await assert.rejects(
      wrapper.send({ type: "fork_branch", entryId: userId }),
      /has not been saved yet/,
    );
    assert.equal(wrapper.isAlive(), true);
    assert.deepEqual(await readdir(sessionDir), []);
  } finally {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("clone 拒绝运行中的会话，并在独立文件中复制答复而保留源 wrapper", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-clone-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "clone fixture", timestamp: Date.now() });
  manager.appendMessage(assistantFixture("fixture response"));
  const cloneLeafId = manager.getLeafId();
  manager.appendSessionInfo("source-only metadata");
  const sourceFile = manager.getSessionFile();
  const sourceBefore = await readFile(sourceFile, "utf8");
  let disposed = false;
  let shutdownEvents = 0;
  const inner = {
    sessionId: manager.getSessionId(), sessionFile: sourceFile, sessionManager: manager,
    isStreaming: true, isCompacting: false, isBashRunning: false,
    extensionRunner: { emit: async () => { shutdownEvents += 1; } },
    agent: { state: {} }, dispose() { disposed = true; },
  };
  const wrapper = new AgentSessionWrapper(inner);
  try {
    await assert.rejects(wrapper.send({ type: "clone", leafId: cloneLeafId }), /Cannot clone while the session is running/);
    inner.isStreaming = false;
    const result = await wrapper.send({ type: "clone", leafId: cloneLeafId });
    const sessions = await SessionManager.list(root, sessionDir);
    const clonedInfo = sessions.find((session) => session.id === result.newSessionId);
    assert.ok(clonedInfo);
    const cloned = SessionManager.open(clonedInfo.path, sessionDir);
    assert.equal(cloned.getHeader().parentSession, sourceFile);
    assert.equal(cloned.getLeafId(), cloneLeafId);
    assert.deepEqual(cloned.buildSessionContext().messages, manager.buildSessionContext().messages);
    assert.equal(wrapper.isAlive(), true);
    assert.equal(disposed, false);
    assert.equal(shutdownEvents, 0);
    assert.equal(await readFile(sourceFile, "utf8"), sourceBefore);
  } finally {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("cancelled session replacement releases its lock", async () => {
  const manager = SessionManager.inMemory(tmpdir());
  let autoRetryEnabled = false;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    setAutoRetryEnabled: (enabled) => { autoRetryEnabled = enabled; },
    extensionRunner: {},
    agent: { state: {} },
    dispose() {},
  });

  try {
    assert.deepEqual(await wrapper.send({ type: "fork", entryId: "missing" }), { cancelled: true });
    await wrapper.send({ type: "set_auto_retry", enabled: true });
    assert.equal(autoRetryEnabled, true);
  } finally {
    wrapper.destroy();
  }
});

test("clone cancels an assistant-free branch without creating a file", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-clone-empty-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "no assistant yet", timestamp: Date.now() });
  const sourceFile = manager.getSessionFile();
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: { emit: async () => {} },
    agent: { state: {} },
    dispose() {},
  });

  try {
    assert.deepEqual(await wrapper.send({ type: "clone" }), { cancelled: true });
    // Since pi 0.99 the first user message already creates the source file.
    assert.deepEqual((await SessionManager.list(root, sessionDir)).map((session) => session.path), [sourceFile]);
  } finally {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("new-session route applies model scope during construction instead of follow-up commands", async () => {
  const source = await readFile(new URL("../app/api/agent/new/route.ts", import.meta.url), "utf8");

  assert.match(source, /initialModel: \{ provider, modelId \}/);
  assert.match(source, /thinkingLevel: explicitThinkingLevel/);
  assert.doesNotMatch(source, /session\.send\(\{ type: "set_model"/);
  assert.doesNotMatch(source, /session\.send\(\{ type: "set_thinking_level"/);
  assert.match(source, /model: state\.model/);
  assert.match(source, /thinkingLevel: state\.thinkingLevel/);
});

test("RPC session startup persists explicit preferences without replaying setters", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  assert.match(startupSource, /persistExplicitStartupPreferences\(/);
  assert.match(startupSource, /modelDefaultChanged && inner\.model[\s\S]*updateCachedDefaultModel\(sessionCwd/);
  // 自动推荐（历史众数）也用于这个会话，但不能当成新的全局默认档位落盘：那会影响之后
  // 创建的所有会话。只有显式选择才写 defaultThinkingLevel。
  assert.match(startupSource, /thinkingLevelExplicit = true/);
  assert.match(startupSource, /\.\.\.\(thinkingLevel && thinkingLevelExplicit \? \{ thinkingLevel \} : \{\}\)/);
});

test("RPC session startup logs stage timings without prompt content", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  for (const timing of ["services", "modelScope", "sessionCreate", "preferences"]) {
    assert.match(startupSource, new RegExp(`startupTimings\\.${timing} = elapsedMs`));
  }
  assert.match(startupSource, /RPC session startup failed/);
  assert.match(startupSource, /stage: startupStage/);
  const failureLog = startupSource.match(/console\.error\("\[pi-web\] RPC session startup failed", \{[\s\S]*?\n    \}\);/)?.[0];
  assert.ok(failureLog);
  assert.doesNotMatch(failureLog, /message:/);
});

test("prompt routes mark only preflight failures as rejected", async () => {
  const existingRoute = await readFile(new URL("../app/api/agent/[id]/route.ts", import.meta.url), "utf8");
  const newRoute = await readFile(new URL("../app/api/agent/new/route.ts", import.meta.url), "utf8");

  for (const source of [existingRoute, newRoute]) {
    assert.match(source, /let promptAccepted = false/);
    assert.match(source, /await .*\.send\(/);
    assert.match(source, /promptAccepted = .*\.type === "prompt"/);
    assert.ok(source.includes('code: "prompt_rejected", accepted: false'));
  }
  // steer / follow_up 同样是提示提交：没被接收时也要带 accepted: false，输入框才会保留草稿。
  assert.ok(existingRoute.includes("getSubmitMode(commandType) && !promptAccepted"));
  assert.ok(newRoute.includes('(commandType === "prompt" || commandType === "submit_first_prompt") && !promptAccepted'));
  assert.match(newRoute, /session\.submitFirstPrompt\([\s\S]*?\n\s+promptAccepted = true;\n\s+return NextResponse\.json\(/);
});

test("exact prompts are sent through before_agent_start instead of the SDK prompt state", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const subagentSource = await readFile(new URL("./subagent-runtime.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));
  const promptSource = source.slice(
    source.indexOf('case "prompt"'),
    source.indexOf('case "abort"'),
  );

  // Pi 0.86 replays agent.state.systemPrompt from the transcript: assigning it throws,
  // and the loop's request context no longer carries a systemPrompt field.
  assert.doesNotMatch(source, /state\.systemPrompt =/);
  assert.doesNotMatch(source, /prepareNextTurnWithContext/);
  assert.doesNotMatch(subagentSource, /state\.systemPrompt =/);
  assert.match(startupSource, /const exactSystemPromptExtension = createExactSystemPromptExtension\(\(\) => exactSystemPromptRef\.current\?\.\(\)\)/);
  assert.match(startupSource, /exactSystemPromptRef\.current = exactSystemPrompt;/);
  assert.match(startupSource, /\{ \.\.\.CHAT_ONLY_RESOURCE_LOADER_OPTIONS, extensionFactories: \[exactSystemPromptExtension\] \}/);
  // Subagent projection now composes exact prompts and preloads in the shared binding;
  // actual provider input is covered in subagent-skills.integration.test.mjs.
  assert.match(startupSource, /\.\.\.skillsBinding!\.loaderOptions/);
  assert.match(subagentSource, /\.\.\.skillsBinding\.loaderOptions/);
  // pi 的预检回调仍是唯一的回执来源；它同时负责认出「派发后、接收前被 Stop 打断」的提交。
  assert.match(promptSource, /preflightResult: \(result\) => \{[\s\S]*?\n\s+acceptPreflight\(\);\n\s+\},/);
  assert.doesNotMatch(promptSource, /requestedToolNames/);
});

test("Stop 的守闸随会话装上，并排在其它 input 钩子之后", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const factories = source.match(/extensionFactories: \[\s*llamaCppExtension,[\s\S]*?\],\s*(?=extensionsOverride:)/)?.[0] ?? "";
  // 内联扩展总排在发现的扩展之后，所以守闸能看到所有钩子跑完之后的状态；少装它等于退回
  // 「消息已写进记录、接口却说不收」的重复发送。
  assert.match(factories, /createSubmitGuardExtension\(\(\) => submitGuard\),\s*\],\s*$/);
  assert.match(source, /submitGuard,\n\s+suppressCompletionNotifications/);
  assert.match(source, /this\.submitGuard\?\.cancelInFlight\(\)/);
});

test("RPC 新会话启动保留显式模型默认值写入边界", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  assert.match(source, /persistExplicitStartupPreferences/);
});

test("custom extension UI receives the fixed headless terminal facade", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const customUiSource = source.slice(
    source.indexOf("private requestExtensionCustomUi"),
    source.indexOf("private requestExtensionUi"),
  );

  assert.match(customUiSource, /createHeadlessCustomUiTui\(/);
  assert.match(customUiSource, /width,/);
});

test("reloading a session invalidates the models cache", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const reloadSource = source.slice(
    source.indexOf('case "reload"'),
    source.indexOf('case "abort_compaction"'),
  );

  assert.match(reloadSource, /await this\.reloadRuntime\(\)/);
  assert.match(reloadSource, /await this\.enqueueModelPreference\(\(\) => this\.fastSessionSetting\.restoreAfterRuntimeReset\(\)\);\s*invalidateModelsCache\(this\.cwd\)/);
});

test("detects unfinished tool calls from agent_end messages and auto-continues once at settle", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const detectorSource = source.slice(
    source.indexOf("function findUnfinishedToolCall"),
    source.indexOf("// AgentSessionWrapper"),
  );
  const startSource = source.slice(
    source.indexOf("  start(): void {"),
    source.indexOf("  setForceEmptySystemPrompt"),
  );
  const settleSource = source.slice(
    source.indexOf("private maybeAutoContinueUnfinishedTool"),
    source.indexOf("  setForceEmptySystemPrompt"),
  );

  // 检测器：只看最后一轮 assistant 的 toolCall 是否缺少对应 toolResult
  assert.match(detectorSource, /function findUnfinishedToolCall/);
  assert.match(detectorSource, /\.filter\(\(block\) => block\.type === "toolCall"\)/);
  assert.match(detectorSource, /resultIds\.add\(result\.toolCallId\)/);
  assert.match(detectorSource, /!resultIds\.has\(call\.id\)/);

  // agent_end 缓存完整消息，agent_settled 时触发检测
  assert.match(startSource, /event\.type === "agent_end"/);
  assert.match(startSource, /this\.lastAgentEndMessages = Array\.isArray\(event\.messages\)/);
  assert.match(startSource, /event\.type === "agent_settled"[\s\S]*?this\.maybeAutoContinueUnfinishedTool\(\)/);

  // 限制：aborted/error/willRetry 不恢复；同一工具调用不重复；每轮最多 3 次
  assert.match(settleSource, /stopReason === "aborted"/);
  assert.match(settleSource, /stopReason === "error"/);
  assert.match(settleSource, /willRetry/);
  assert.match(settleSource, /MAX_AUTO_CONTINUE_TURNS/);
  assert.match(settleSource, /this\.lastAutoContinuedToolCallId === unfinished\.toolCallId/);
  assert.match(settleSource, /this\.inner\.followUp\(/);
  assert.match(settleSource, /type: "auto_continue"/);
  assert.match(settleSource, /type: "auto_continue_stopped"/);
});

test("agent_settled triggers one-shot file-level session title generation", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startSource = source.slice(
    source.indexOf("  start(): void {"),
    source.indexOf("  setForceEmptySystemPrompt"),
  );
  const titleSource = source.slice(
    source.indexOf("private maybeAutoTitleSession"),
    source.indexOf("  setForceEmptySystemPrompt"),
  );

  // agent_settled 时触发（与工具中断恢复并列），且只尝试一次
  assert.match(startSource, /event\.type === "agent_settled"[\s\S]*?this\.maybeAutoTitleSession\(\)/);
  assert.match(titleSource, /autoTitleTriggered/);
  // 走文件级独立 services（不借用主 agent transport），成功后广播事件刷新前端
  assert.match(titleSource, /generateTitleForSessionFile\(/);
  assert.match(titleSource, /existsSync\(sessionFile\)/);
  assert.match(titleSource, /invalidateSessionListCache\(\)/);
  assert.match(titleSource, /type: "session_title_generated"/);
  assert.match(titleSource, /console\.error\(/);
});

test("new user prompt resets the auto-continue counters", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const promptSource = source.slice(
    source.indexOf("case \"prompt\": {"),
    source.indexOf("case \"abort\":"),
  );
  assert.match(promptSource, /this\.autoContinueCount = 0/);
  assert.match(promptSource, /this\.lastAutoContinuedToolCallId = null/);
});

test("abort releases pending extension UI before waiting for the session to become idle", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const abortSource = source.slice(
    source.indexOf('case "abort":'),
    source.indexOf('case "get_state":'),
  );
  const dialogSource = source.slice(
    source.indexOf("private requestExtensionCustomUi"),
    source.indexOf("private createExtensionUiContext"),
  );

  assert.match(abortSource, /this\.aborting = true/);
  assert.ok(abortSource.indexOf("this.extensionUiAbortController.abort(") < abortSource.indexOf("this.inner.abort()"));
  assert.match(abortSource, /activeAskToolStarts\.clear\(\)/);
  assert.match(dialogSource, /const stopSignal = this\.extensionUiAbortController\.signal/);
  assert.match(dialogSource, /stopSignal\.aborted/);
  assert.match(dialogSource, /type: "extension_ui_closed"/);
});

test("abort does not let a cancelled ask dialog immediately enqueue another blocking dialog", async () => {
  const jiti = createJiti(import.meta.url);
  const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
  let extensionSequence;
  const inner = {
    isBashRunning: false,
    sessionManager: { getEntries: () => [] },
    extensionRunner: { getRegisteredCommands: () => [] },
    abort: async () => { await extensionSequence; },
    dispose: () => {},
  };
  const wrapper = new AgentSessionWrapper(inner);
  const events = [];
  wrapper.onEvent((event) => events.push(event));
  const ui = wrapper.createExtensionUiContext();
  const firstQuestion = ui.select("第一题", ["A", "B"]);
  extensionSequence = firstQuestion.then(
    () => ui.select("第二题", ["C", "D"]),
    (error) => error,
  );

  await Promise.race([
    wrapper.send({ type: "abort" }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("abort 超过 500ms 未返回")), 500)),
  ]);

  assert.equal((await extensionSequence).name, "AbortError");
  assert.equal(events.filter((event) => event.type === "extension_ui_request").length, 1);
  assert.equal(events.filter((event) => event.type === "extension_ui_closed").length, 1);
  wrapper.destroy();
});

test("SSE reconnect replays the active ask definition before its pending UI request", async () => {
  const jiti = createJiti(import.meta.url);
  const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
  let publishAgentEvent;
  const inner = {
    sessionId: "ask-reconnect-session",
    isStreaming: true,
    isCompacting: false,
    isBashRunning: false,
    sessionManager: { getEntries: () => [], getCwd: () => "/tmp" },
    agent: { signal: undefined, toolExecution: "sequential", state: { tools: [] } },
    extensionRunner: { getRegisteredCommands: () => [] },
    subscribe: (listener) => {
      publishAgentEvent = listener;
      return () => {};
    },
    dispose: () => {},
  };
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();

  publishAgentEvent({
    type: "tool_execution_start",
    toolCallId: "ask-1",
    toolName: "ask_user_question",
    args: { questions: [{}, {}] },
  });
  const [active] = wrapper.getActiveTools();
  assert.equal(active.toolName, "ask_user_question");
  assert.deepEqual(active.args, { questions: [{}, {}] });
  assert.ok(active.elapsedMs >= 0);
  const pendingSelection = wrapper.createExtensionUiContext().select("第一题", ["A", "B"]);

  const replayedEvents = [];
  wrapper.onEvent((event) => replayedEvents.push(event));
  assert.deepEqual(
    replayedEvents.map((event) => event.type),
    ["tool_execution_start", "extension_ui_request"],
  );
  assert.equal(replayedEvents[0].toolCallId, "ask-1");

  await wrapper.send({
    type: "extension_ui_response",
    id: replayedEvents[1].id,
    value: "A",
  });
  assert.equal(await pendingSelection, "A");

  publishAgentEvent({
    type: "tool_execution_end",
    toolCallId: "ask-1",
    toolName: "ask_user_question",
  });
  assert.deepEqual(wrapper.getActiveTools(), []);
  const afterCompletion = [];
  wrapper.onEvent((event) => afterCompletion.push(event));
  assert.deepEqual(afterCompletion, []);
  wrapper.destroy();
});

test("Shadow runtime bind and reload share the same fail-soft restore boundary", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const bindSource = source.slice(source.indexOf("private ensureExtensionsBound"), source.indexOf("private async waitForExtensionsBound"));
  const reloadSource = source.slice(source.indexOf('case "reload"'), source.indexOf('case "abort_compaction"'));

  assert.match(bindSource, /await this\.restoreShadowSessionSetting\(\)/);
  assert.match(reloadSource, /await this\.restoreShadowSessionSetting\(\)/);
  assert.doesNotMatch(source, /shadowSessionSetting\.restoreAfterRuntimeReset\(\)/);
});

test("direct prompt Shadow toggle uses the persisted session coordinator", async () => {
  const jiti = createJiti(import.meta.url);
  const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
  const entries = [];
  const actions = [];
  const sessionManager = {
    getEntries: () => entries,
    appendCustomEntry(customType, data) {
      const entry = { type: "custom", customType, data, id: `entry-${entries.length + 1}` };
      entries.push(entry);
      return entry.id;
    },
    getEntry: (id) => entries.find((entry) => entry.id === id),
    getCwd: () => process.cwd(),
  };
  const inner = {
    sessionId: "session-shadow",
    sessionManager,
    extensionRunner: {
      getRegisteredCommands: () => [{
        name: "shadow",
        sourceInfo: { path: "/pkg/pi-shadow-mind/dist/index.js", source: "npm:pi-shadow-mind" },
        handler: async (action) => { actions.push(action); },
      }],
      createCommandContext: () => ({}),
    },
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    dispose: () => {},
  };
  const wrapper = new AgentSessionWrapper(inner);
  try {
    assert.deepEqual(await wrapper.send({ type: "prompt", message: "/shadow PAUSE" }), { kind: "shadow-setting", enabled: false });
    assert.deepEqual(actions, ["pause"]);
    assert.equal(entries.at(-1)?.customType, "pi-web-shadow-mind-state");
    assert.deepEqual(entries.at(-1)?.data, { enabled: false });
  } finally {
    wrapper.destroy();
  }
});

test("a subagent wrapper reports a settled turn only once nothing is left to do", () => {
  const settled = [];
  let listener;
  const inner = {
    sessionId: "child",
    sessionFile: "/tmp/child.jsonl",
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    sessionManager: { getCwd: () => "/tmp", getSessionName: () => undefined },
    extensionRunner: {},
    agent: { state: {} },
    subscribe: (next) => { listener = next; return () => {}; },
    dispose() {},
  };
  const wrapper = new AgentSessionWrapper(inner, new Set(), "test", { onDirectTurnSettled: (aborted) => settled.push(aborted) });

  try {
    wrapper.start();
    listener({ type: "agent_start" });
    inner.isStreaming = true;
    listener({ type: "agent_settled", aborted: false });
    assert.deepEqual(settled, [], "another run is under way");
    inner.isStreaming = false;
    listener({ type: "agent_settled", aborted: false });
    assert.deepEqual(settled, [false]);
    // Only a run counts: a second settle with no run behind it reports nothing.
    listener({ type: "agent_settled", aborted: false });
    assert.deepEqual(settled, [false]);
    listener({ type: "agent_start" });
    listener({ type: "agent_settled", aborted: true });
    assert.deepEqual(settled, [false, true]);
  } finally {
    wrapper.destroy();
  }
});

test("a session_before_fork handler can cancel the chat's fork, as in pi; nothing is written", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-root-fork-hook-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendModelChange("test", "test-model");
  manager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant", content: [{ type: "text", text: "reply" }], api: "test", provider: "test", model: "test",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop", timestamp: Date.now(),
  });
  const secondId = manager.appendMessage({ role: "user", content: "second", timestamp: Date.now() });
  const events = [];
  let cancel = true;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: manager.getSessionFile(),
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: {
      hasHandlers: (type) => type === "session_before_fork",
      emit: async (event) => { events.push(event); return cancel ? { cancel: true } : undefined; },
    },
    agent: { state: {} },
    dispose() {},
  });
  try {
    assert.deepEqual(await wrapper.send({ type: "fork", entryId: secondId }), { cancelled: true });
    assert.deepEqual(events, [{ type: "session_before_fork", entryId: secondId, position: "before" }]);
    assert.equal((await SessionManager.list(root, sessionDir)).length, 1);
    cancel = false;
    const forked = await wrapper.send({ type: "fork", entryId: secondId });
    assert.equal(forked.cancelled, false);
    assert.equal((await SessionManager.list(root, sessionDir)).length, 2);
  } finally {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * A session whose extension asks in a dialog before a fork, clone or tree move, as pi's
 * confirm-destructive example does, run the way pi's runner runs it: a handler that throws
 * is logged and skipped, so the event's result stays undefined.
 */
async function sessionWithGuardDialog() {
  const root = await mkdtemp(join(tmpdir(), "pi-web-guard-dialog-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendModelChange("test", "test-model");
  manager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant", content: [{ type: "text", text: "reply" }], api: "test", provider: "test", model: "test",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop", timestamp: Date.now(),
  });
  const secondId = manager.appendMessage({ role: "user", content: "second", timestamp: Date.now() });
  const asked = [];
  const navigated = [];
  let uiContext;
  const runner = {
    hasHandlers: (type) => type === "session_before_fork" || type === "session_before_tree",
    emit: async (event) => {
      if (event.type !== "session_before_fork" && event.type !== "session_before_tree") return undefined;
      asked.push(event);
      try {
        if (await uiContext.select(`${event.type}?`, ["Yes", "No"]) !== "Yes") return { cancel: true };
      } catch {
        // pi's runner reports the error and goes on.
      }
      return undefined;
    },
  };
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: manager.getSessionFile(),
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    agent: { state: {} },
    abort: async () => {},
    clearQueue: () => ({ steering: [], followUp: [] }),
    getActiveToolNames: () => [],
    async bindExtensions(bindings) { uiContext = bindings.uiContext; },
    // As pi's navigateTree(): the hook first, then the move.
    async navigateTree(targetId) {
      const result = await runner.emit({ type: "session_before_tree", preparation: { targetId } });
      if (result?.cancel) return { cancelled: true };
      navigated.push(targetId);
      return { cancelled: false };
    },
    extensionRunner: runner,
    dispose() {},
  });
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  const dialogs = [];
  wrapper.onEvent((event) => {
    if (event.type === "extension_ui_request" && event.method === "select") dialogs.push(event);
  });
  let shown = 0;
  /** The next dialog the session shows, once it has. */
  const nextDialog = async () => {
    for (let waited = 0; dialogs.length === shown; waited += 5) {
      assert.ok(waited < 2000, "no dialog was shown");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return dialogs[shown++];
  };
  const answer = async (value) => wrapper.send({ type: "extension_ui_response", id: (await nextDialog()).id, value });
  const files = async () => (await SessionManager.list(root, sessionDir)).length;
  const cleanup = async () => {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  };
  return { wrapper, manager, secondId, asked, navigated, nextDialog, answer, files, cleanup };
}

test("a Stop never answers a fork's session_before_fork dialog for the user: before it, it shows; during it, it cancels", async () => {
  const s = await sessionWithGuardDialog();
  try {
    // A Stop of an earlier run: the dialog still shows, and its answer counts.
    await s.wrapper.send({ type: "abort" });
    let forking = s.wrapper.send({ type: "fork", entryId: s.secondId });
    await s.answer("No");
    assert.deepEqual(await forking, { cancelled: true });
    assert.equal(await s.files(), 1);

    // A Stop while the dialog waits closes it, as pi's TUI answers a closed one: no fork.
    forking = s.wrapper.send({ type: "fork", entryId: s.secondId });
    await s.nextDialog();
    await s.wrapper.send({ type: "abort" });
    assert.deepEqual(await forking, { cancelled: true });
    assert.equal(await s.files(), 1);

    forking = s.wrapper.send({ type: "fork", entryId: s.secondId });
    await s.answer("Yes");
    assert.equal((await forking).cancelled, false);
    assert.equal(await s.files(), 2);
  } finally {
    await s.cleanup();
  }
});

test("clone asks session_before_fork handlers at the leaf, as pi's /clone, and says when one cancelled", async () => {
  const s = await sessionWithGuardDialog();
  try {
    const leafId = s.manager.getLeafId();
    await s.wrapper.send({ type: "abort" });
    let cloning = s.wrapper.send({ type: "clone", leafId });
    await s.answer("No");
    assert.deepEqual(await cloning, { cancelled: true, byExtension: true });
    assert.deepEqual(s.asked, [{ type: "session_before_fork", entryId: leafId, position: "at" }]);
    assert.equal(await s.files(), 1);

    cloning = s.wrapper.send({ type: "clone", leafId });
    await s.nextDialog();
    await s.wrapper.send({ type: "abort" });
    assert.deepEqual(await cloning, { cancelled: true, byExtension: true });
    assert.equal(await s.files(), 1);

    cloning = s.wrapper.send({ type: "clone", leafId });
    await s.answer("Yes");
    assert.equal((await cloning).cancelled, false);
    assert.equal(await s.files(), 2);
  } finally {
    await s.cleanup();
  }
});

test("an earlier Stop does not answer a session_before_tree dialog", async () => {
  const s = await sessionWithGuardDialog();
  try {
    await s.wrapper.send({ type: "abort" });
    const navigating = s.wrapper.send({ type: "navigate_tree", targetId: s.secondId });
    await s.answer("No");
    assert.deepEqual(await navigating, { cancelled: true });
    assert.deepEqual(s.navigated, []);
  } finally {
    await s.cleanup();
  }
});
test("默认偏好写不进去时仍创建会话，只记一条告警", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const preferencesSource = source.slice(
    source.indexOf('startupStage = "preferences";'),
    source.indexOf("if (persistedPreferences.modelDefaultChanged"),
  );
  assert.ok(preferencesSource.length > 0, "找不到启动偏好的持久化段");
  // settings.json 的 proper-lockfile 竞争（E2E 里并发建会话时必现）不能让整个会话创建失败：
  // 这次运行已按显式选择生效，只是「下次新建会话的默认值」没更新。
  assert.match(preferencesSource, /try \{[\s\S]*?await persistExplicitStartupPreferences\(/);
  assert.match(preferencesSource, /catch \(error\) \{[\s\S]*?console\.warn\(/);
  assert.doesNotMatch(preferencesSource, /throw error;/);
});
