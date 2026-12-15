import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os, { tmpdir } from "node:os";
import path, { dirname, join } from "node:path";
import test from "node:test";
import { buildContextEntries, SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, interopDefault: true, moduleCache: false });
const {
  createClonedSession,
  createForkedSession,
  createSideSession,
  forkSessionIntoCwd,
  SessionForkError,
} = await jiti.import("./session-fork.ts");
const { SUBAGENT_META_TYPE } = await jiti.import("./subagents.ts");
const { readSessionToolSelection } = await jiti.import("./session-tool-selection.ts");
const { forkPlanFor, shouldTruncateFork, FORK_TRUNCATE_MIN_BYTES } = await jiti.import("./session-fork-truncate.ts");

async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-web-session-fork-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.HOME = join(root, "home");
  process.env.USERPROFILE = join(root, "home");
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    await rm(root, { recursive: true, force: true });
  });
  return { cwd: join(root, "project"), sessionDir: join(root, "sessions") };
}

const user = (text) => ({ role: "user", content: text, timestamp: Date.now() });
const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() });

function lines(filePath) {
  return readFileSync(filePath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

function storedName(filePath) {
  return SessionManager.open(filePath).getSessionName();
}

function refusal(code) {
  return (error) => error instanceof SessionForkError && error.code === code;
}

function branchedSession({ cwd, sessionDir }) {
  const manager = SessionManager.create(cwd, sessionDir);
  const u1 = manager.appendMessage(user("question"));
  const a1 = manager.appendMessage(assistant("first answer"));
  manager.appendLabelChange(u1, "start");
  manager.branch(u1);
  const a2 = manager.appendMessage(assistant("second answer"));
  return { manager, path: manager.getSessionFile(), u1, a1, a2 };
}

function createSource(t, entries) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-session-fork-"));
  const sessionDir = path.join(root, "sessions");
  fs.mkdirSync(sessionDir, { recursive: true });
  const source = path.join(sessionDir, "2026-01-01T00-00-00-000Z_11111111-1111-4111-8111-111111111111.jsonl");
  const header = {
    type: "session",
    version: 3,
    id: "11111111-1111-4111-8111-111111111111",
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: root,
  };
  fs.writeFileSync(source, `${[header, ...entries].map(JSON.stringify).join("\n")}\n`, "utf8");
  const original = fs.readFileSync(source, "utf8");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { source, original };
}

function message(id, parentId, role, content, extra = {}) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T00:00:01.000Z",
    message: { role, content, ...extra },
  };
}

test("首条用户消息分叉会创建仅含合法 header 的持久化会话", (t) => {
  const firstUser = message("user-1", null, "user", "你好");
  const { source, original } = createSource(t, [firstUser]);

  const result = createForkedSession(source, firstUser.id);

  assert.equal(fs.existsSync(result.newSessionFile), true);
  const lines = fs.readFileSync(result.newSessionFile, "utf8").trimEnd().split("\n");
  assert.equal(lines.length, 1);
  const header = JSON.parse(lines[0]);
  assert.equal(header.type, "session");
  assert.equal(header.id, result.newSessionId);
  assert.equal(header.parentSession, source);
  assert.equal(SessionManager.open(result.newSessionFile).getSessionId(), result.newSessionId);
  assert.equal(fs.readFileSync(source, "utf8"), original);
});

test("用户消息分叉复制到该消息之前", (t) => {
  const firstUser = message("user-1", null, "user", "问题一");
  const assistant = message("assistant-1", firstUser.id, "assistant", [{ type: "text", text: "回答一" }]);
  const secondUser = message("user-2", assistant.id, "user", "问题二");
  const { source } = createSource(t, [firstUser, assistant, secondUser]);

  const result = createForkedSession(source, secondUser.id);
  const entries = SessionManager.open(result.newSessionFile).getEntries();

  assert.deepEqual(entries.map((entry) => entry.id), [firstUser.id, assistant.id]);
});

test("助手消息分叉保留当前回答", (t) => {
  const user = message("user-1", null, "user", "问题");
  const assistant = message("assistant-1", user.id, "assistant", [{ type: "text", text: "回答" }]);
  const { source } = createSource(t, [user, assistant]);

  const result = createForkedSession(source, assistant.id);
  const manager = SessionManager.open(result.newSessionFile);

  assert.deepEqual(manager.getEntries().map((entry) => entry.id), [user.id, assistant.id]);
  assert.equal(manager.getHeader()?.parentSession, source);
});

test("助手工具调用分叉会包含全部匹配的工具结果", (t) => {
  const user = message("user-1", null, "user", "执行工具");
  const assistant = message("assistant-1", user.id, "assistant", [
    { type: "toolCall", id: "call-1", name: "read", arguments: {} },
    { type: "toolCall", id: "call-2", name: "read", arguments: {} },
  ]);
  const firstResult = message("result-1", assistant.id, "toolResult", [], { toolCallId: "call-1" });
  const secondResult = message("result-2", firstResult.id, "toolResult", [], { toolCallId: "call-2" });
  const nextAssistant = message("assistant-2", secondResult.id, "assistant", [{ type: "text", text: "完成" }]);
  const { source } = createSource(t, [user, assistant, firstResult, secondResult, nextAssistant]);

  const result = createForkedSession(source, assistant.id);
  const ids = SessionManager.open(result.newSessionFile).getEntries().map((entry) => entry.id);

  assert.deepEqual(ids, [user.id, assistant.id, firstResult.id, secondResult.id]);
});

test("助手工具调用未完成时拒绝分叉且不修改源文件", (t) => {
  const user = message("user-1", null, "user", "执行工具");
  const assistant = message("assistant-1", user.id, "assistant", [
    { type: "toolCall", id: "call-1", name: "read", arguments: {} },
  ]);
  const { source, original } = createSource(t, [user, assistant]);

  assert.throws(
    () => createForkedSession(source, assistant.id),
    /unfinished tool calls/,
  );
  assert.equal(fs.readFileSync(source, "utf8"), original);
});

test("持久化后的校验失败会清理本次创建的会话文件", (t) => {
  const firstUser = message("user-1", null, "user", "你好");
  const { source } = createSource(t, [firstUser]);
  const before = new Set(fs.readdirSync(path.dirname(source)));
  const originalOpen = SessionManager.open;
  let openCount = 0;
  SessionManager.open = function patchedOpen(...args) {
    openCount += 1;
    if (openCount === 3) throw new Error("validation failed");
    return originalOpen.apply(this, args);
  };

  try {
    assert.throws(() => createForkedSession(source, firstUser.id), /validation failed/);
  } finally {
    SessionManager.open = originalOpen;
  }
  assert.deepEqual(new Set(fs.readdirSync(path.dirname(source))), before);
});

test("无效或非消息节点不能分叉", (t) => {
  const custom = { type: "custom", id: "custom-1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", customType: "test" };
  const { source } = createSource(t, [custom]);

  assert.throws(() => createForkedSession(source, "missing"), /Invalid message entry ID/);
  assert.throws(() => createForkedSession(source, custom.id), /Invalid message entry ID/);
});

test("复制当前分支会保留叶节点并且不修改源文件", (t) => {
  const user = message("user-1", null, "user", "执行工具");
  const assistant = message("assistant-1", user.id, "assistant", [
    { type: "toolCall", id: "call-1", name: "read", arguments: {} },
  ]);
  const resultEntry = message("result-1", assistant.id, "toolResult", [], { toolCallId: "call-1" });
  const finalAssistant = message("assistant-2", resultEntry.id, "assistant", [{ type: "text", text: "完成" }]);
  const { source, original } = createSource(t, [user, assistant, resultEntry, finalAssistant]);

  const result = createClonedSession(source, finalAssistant.id);
  const cloned = SessionManager.open(result.newSessionFile);

  assert.deepEqual(cloned.getEntries().map((entry) => entry.id), [user.id, assistant.id, resultEntry.id, finalAssistant.id]);
  assert.equal(cloned.getHeader()?.parentSession, source);
  assert.equal(fs.readFileSync(source, "utf8"), original);
});

test("没有助手回复的分支不能复制", (t) => {
  const user = message("user-1", null, "user", "尚未回复");
  const { source } = createSource(t, [user]);
  assert.throws(() => createClonedSession(source, user.id), /assistant-free/);
});

test("存在未完成工具调用的分支不能复制且不创建文件", (t) => {
  const user = message("user-1", null, "user", "执行工具");
  const assistant = message("assistant-1", user.id, "assistant", [
    { type: "toolCall", id: "call-1", name: "read", arguments: {} },
  ]);
  const { source, original } = createSource(t, [user, assistant]);
  const sessionDir = path.dirname(source);
  const before = new Set(fs.readdirSync(sessionDir));

  assert.throws(
    () => createClonedSession(source, assistant.id),
    /unfinished tool calls/,
  );
  assert.deepEqual(new Set(fs.readdirSync(sessionDir)), before);
  assert.equal(fs.readFileSync(source, "utf8"), original);
});

test("最新压缩边界之前的未完成工具调用不阻止复制", (t) => {
  const user = message("user-1", null, "user", "执行工具");
  const interrupted = message("assistant-1", user.id, "assistant", [
    { type: "toolCall", id: "call-1", name: "read", arguments: {} },
  ]);
  const keptUser = message("user-2", interrupted.id, "user", "继续");
  const compaction = {
    type: "compaction",
    id: "compact-1",
    parentId: keptUser.id,
    timestamp: "2026-01-01T00:00:03.000Z",
    summary: "Earlier interrupted work",
    firstKeptEntryId: keptUser.id,
    tokensBefore: 100,
  };
  const finalAssistant = message("assistant-2", compaction.id, "assistant", [{ type: "text", text: "完成" }]);
  const { source } = createSource(t, [user, interrupted, keptUser, compaction, finalAssistant]);

  const result = createClonedSession(source, finalAssistant.id);

  assert.ok(fs.existsSync(result.newSessionFile));
});

// pi 1.5.2's Fork of a session whose folder is gone (`switchToForkedSession()`):
// SessionManager.forkFrom() copies the whole file into the chosen folder.
test("forks a session whose folder is gone into another folder, every branch and its name along", async (t) => {
  const { cwd } = await scratch(t);
  mkdirSync(cwd, { recursive: true });
  // The default session directory, where pi files a session of `cwd`.
  const source = branchedSession({ cwd, sessionDir: undefined });
  source.manager.appendSessionInfo("Release notes");
  const before = readFileSync(source.path, "utf8");
  rmSync(cwd, { recursive: true });
  const moved = join(dirname(cwd), "moved");
  mkdirSync(moved);

  const fork = forkSessionIntoCwd(source.path, moved);

  assert.notEqual(fork.sessionId, source.manager.getSessionId());
  assert.ok(fork.path.endsWith(`_${fork.sessionId}.jsonl`));
  const [header, ...entries] = lines(fork.path);
  assert.equal(header.cwd, moved);
  assert.equal(header.parentSession, source.path);
  // Filed under the new folder's session directory, as pi files it.
  assert.equal(dirname(fork.path), SessionManager.create(moved).getSessionDir());
  assert.notEqual(dirname(fork.path), dirname(source.path));
  // The whole file, not one branch: both answers, the label and the name.
  assert.deepEqual(
    entries.filter((entry) => entry.type === "message").map((entry) => entry.message.content[0]?.text ?? entry.message.content),
    ["question", "first answer", "second answer"],
  );
  assert.ok(entries.some((entry) => entry.type === "label" && entry.label === "start"));
  assert.equal(storedName(fork.path), "Release notes");
  assert.equal(readFileSync(source.path, "utf8"), before, "the source is untouched");
});

test("a fork into another folder is offered only where pi offers it", async (t) => {
  const { cwd, sessionDir } = await scratch(t);
  mkdirSync(cwd, { recursive: true });
  const target = join(dirname(cwd), "target");
  mkdirSync(target);
  assert.throws(() => forkSessionIntoCwd(join(sessionDir, "missing.jsonl"), target), refusal("not_found"));

  const source = branchedSession({ cwd, sessionDir });
  // The source's own folder still exists: pi asks nothing, and neither does pi-web.
  assert.throws(() => forkSessionIntoCwd(source.path, target), refusal("cwd-exists"));

  // A side chat and a subagent keep their family; refused before the folder is gone too.
  const side = createSideSession(source.path);
  const subagent = SessionManager.create(cwd, sessionDir, { parentSession: source.path });
  subagent.appendCustomEntry(SUBAGENT_META_TYPE, { version: 1, parentSessionId: "parent", parentSessionPath: source.path });
  subagent.appendMessage(user("task"));
  subagent.appendMessage(assistant("done"));

  const timestamp = new Date().toISOString();
  const setupOnly = join(sessionDir, "setup-only.jsonl");
  writeFileSync(setupOnly, [
    { type: "session", version: 3, id: "setup-only", timestamp, cwd },
    { type: "model_change", id: "m1", parentId: null, timestamp, provider: "p", modelId: "m" },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");

  rmSync(cwd, { recursive: true });
  assert.throws(() => forkSessionIntoCwd(side.path, target), refusal("side"));
  assert.throws(() => forkSessionIntoCwd(subagent.getSessionFile(), target), refusal("subagent"));
  assert.throws(() => forkSessionIntoCwd(setupOnly, target), refusal("empty"));
  // The chosen folder must exist and be a folder.
  assert.throws(() => forkSessionIntoCwd(source.path, join(target, "nowhere")), refusal("cwd-invalid"));
  const file = join(target, "file.txt");
  writeFileSync(file, "x");
  assert.throws(() => forkSessionIntoCwd(source.path, file), refusal("cwd-invalid"));
  assert.ok(existsSync(forkSessionIntoCwd(source.path, target).path));
});

/**
 * 构造一个「够大 + 有压缩边界」的会话：压缩之前塞满历史，压缩之后只有两轮对话。
 * 体积必须真的超过阈值，才能走真实截断路径而不是测试捷径。
 */
function bigCompactedSession({ cwd, sessionDir }) {
  const manager = SessionManager.create(cwd, sessionDir);
  manager.appendCustomEntry("pi-web:tool-selection", { version: 1, tools: ["bash", "read", "edit"] });
  manager.appendModelChange("magpie", "codex/gpt-6.1-sol");
  manager.appendSessionInfo("Big compacted session");
  const filler = "x".repeat(60_000);
  let firstUser;
  for (let index = 0; index < 300; index += 1) {
    const u = manager.appendMessage(user(`${index}: ${filler}`));
    firstUser ??= u;
    manager.appendMessage(assistant(`${index}: ${filler}`));
  }
  manager.appendLabelChange(firstUser, "opening");
  const kept = manager.appendMessage(user("kept-window question"));
  manager.appendMessage(assistant("kept-window answer"));
  manager.appendLabelChange(kept, "kept-start");
  manager.appendCompaction("summary of the discarded history", kept, 123_456);
  manager.appendMessage(user("after compaction"));
  const leafId = manager.appendMessage(assistant("after compaction answer"));
  return { manager, leafId, keptId: kept, firstUserId: firstUser, compactionId: manager.getEntries().find((entry) => entry.type === "compaction").id };
}

test("大文件从索引和冷存储重开后，克隆保留压缩投影与自定义会话目录", async (t) => {
  const { openRuntimeSessionManager, getRuntimeEntryStorage } = await jiti.import("./runtime-entry-storage.ts");
  const { readIndexedContextPage } = await jiti.import("./session-content-index.ts");
  const { cwd, sessionDir } = await scratch(t);
  const { manager, leafId, firstUserId } = bigCompactedSession({ cwd, sessionDir });
  const source = manager.getSessionFile();
  const sourceSize = statSync(source).size;
  const page = await readIndexedContextPage(source, { tail: 2 });
  assert.equal(page.leafId, leafId);
  assert.equal(page.entries.at(-1).id, leafId);

  // 不降低默认阈值，确认真实重开入口会卸载压缩前的正文。
  const reopened = openRuntimeSessionManager(source, undefined, sessionDir);
  const storage = getRuntimeEntryStorage(reopened);
  const stats = storage.stats();
  assert.ok(stats.coldEntries >= 600);
  assert.ok(stats.retainedPayloadBytes < 10_000);
  const clone = createClonedSession(source, leafId, {
    entries: reopened.getEntries(),
    ...forkPlanFor(reopened.getBranch(leafId)),
  });
  assert.equal(dirname(clone.newSessionFile), sessionDir);
  assert.ok(statSync(clone.newSessionFile).size < sourceSize / 10);
  const cloned = SessionManager.open(clone.newSessionFile);
  assert.equal(cloned.getEntry(firstUserId), undefined);
  assert.deepEqual(cloned.buildSessionProjection().messages, manager.buildSessionProjection().messages);
  assert.equal(statSync(source).size, sourceSize);
  assert.equal(storage.stats().retainedPayloadBytes, stats.retainedPayloadBytes);
});

test("超大会话 Fork 从最后一次压缩处截断，模型上下文保持不变", async (t) => {
  const { cwd, sessionDir } = await scratch(t);
  const { manager, leafId, keptId } = bigCompactedSession({ cwd, sessionDir });
  const sourceFile = manager.getSessionFile();
  const sourceSize = statSync(sourceFile).size;
  assert.ok(sourceSize > FORK_TRUNCATE_MIN_BYTES, `夹具必须超过阈值：${sourceSize}`);

  const entries = manager.getEntries();
  const plan = forkPlanFor(manager.getBranch(leafId));
  const cut = plan.cut;
  assert.equal(cut?.firstKeptEntryId, keptId);

  const fork = createForkedSession(sourceFile, leafId, { entries, ...plan });
  const forkSize = statSync(fork.newSessionFile).size;
  assert.ok(forkSize * 10 < sourceSize, `截断后应远小于源文件：${forkSize} vs ${sourceSize}`);

  const forked = SessionManager.open(fork.newSessionFile);
  // 命门：模型看到的消息与复制整份完全一致（标签条目在 SDK 的分支写入里会挪到末尾，只比消息）。
  const messageIds = (list) => list.filter((entry) => entry.type === "message").map((entry) => entry.id);
  assert.deepEqual(
    messageIds(buildContextEntries(forked.getEntries(), leafId)),
    messageIds(buildContextEntries(entries, leafId)),
  );

  // 压缩之前的会话级设置必须补写回来。
  assert.deepEqual(readSessionToolSelection(forked.getEntries()), ["bash", "read", "edit"]);
  assert.equal(forked.getSessionName(), "Big compacted session");

  // header 显示metadata 仍指向源会话，侧栏才归得到父会话下。
  const header = JSON.parse(readFileSync(fork.newSessionFile, "utf8").split("\n")[0]);
  assert.equal(header.parentSession, sourceFile);
  // 压缩之前的标签被剪掉，保留段上的标签留下。
  assert.equal(forked.getLabel("opening"), undefined);
});

test("压缩之前的标签与丢弃条目一起剪掉，保留段上的标签留下", async (t) => {
  const { cwd, sessionDir } = await scratch(t);
  const { manager, leafId, keptId } = bigCompactedSession({ cwd, sessionDir });
  const sourceFile = manager.getSessionFile();
  const entries = manager.getEntries();
  const plan = forkPlanFor(manager.getBranch(leafId));
  const fork = createForkedSession(sourceFile, leafId, { entries, ...plan });
  const forked = SessionManager.open(fork.newSessionFile);
  assert.equal(forked.getLabel(keptId), "kept-start");
  // 被丢弃的条目不应当还出现在新文件里。
  const ids = new Set(forked.getEntries().map((entry) => entry.id));
  assert.equal(ids.has(manager.getEntries()[3].id), false);
});

test("截断点找不到对应压缩条目时退回整份复制", async (t) => {
  const { cwd, sessionDir } = await scratch(t);
  const { manager, leafId, keptId } = bigCompactedSession({ cwd, sessionDir });
  const sourceFile = manager.getSessionFile();
  const sourceSize = statSync(sourceFile).size;
  const entries = manager.getEntries();
  const fork = createForkedSession(sourceFile, leafId, {
    entries,
    cut: { compactionEntryId: "deadbeef", firstKeptEntryId: keptId },
  });
  // 兜底必须是完整复制：体积与源文件同一量级，内容也包含压缩前的历史。
  const forkSize = statSync(fork.newSessionFile).size;
  assert.ok(forkSize > sourceSize * 0.9, `应退回整份复制：${forkSize} vs ${sourceSize}`);
  const messageIds = (list) => list.filter((entry) => entry.type === "message").map((entry) => entry.id);
  assert.deepEqual(
    messageIds(buildContextEntries(SessionManager.open(fork.newSessionFile).getEntries(), leafId)),
    messageIds(buildContextEntries(entries, leafId)),
  );
});

test("截断后侧聊仍然带元数据、名字与边界记录", async (t) => {
  const { cwd, sessionDir } = await scratch(t);
  const { manager, leafId } = bigCompactedSession({ cwd, sessionDir });
  const sourceFile = manager.getSessionFile();
  const entries = manager.getEntries();
  const plan = forkPlanFor(manager.getBranch(leafId));
  const side = createSideSession(sourceFile, leafId, "quoted text", { entries, ...plan });
  const sideEntries = lines(side.path);
  assert.equal(sideEntries[0].type, "session");
  assert.equal(sideEntries[1].customType, "pi-web:side");
  // 首条被复制的记录（补写的会话级条目）挂在元数据下。
  assert.equal(sideEntries[2].parentId, sideEntries[1].id);
  // 压缩边界仍在祖先链上，侧栏与上下文投影才看得到摘要。
  const sideManager = SessionManager.open(side.path);
  const compaction = sideManager.getEntries().find((entry) => entry.type === "compaction");
  assert.ok(compaction);
  assert.equal(
    sideManager.getBranch(sideManager.getLeafId()).some((entry) => entry.id === compaction.id),
    true,
  );
  assert.ok(statSync(side.path).size * 10 < statSync(sourceFile).size);
});

test("shouldTruncateFork 只在体积够大且收益过半时成立", () => {
  assert.equal(shouldTruncateFork(FORK_TRUNCATE_MIN_BYTES - 1, 1024), false);
  assert.equal(shouldTruncateFork(FORK_TRUNCATE_MIN_BYTES, FORK_TRUNCATE_MIN_BYTES / 2 + 1), false);
  assert.equal(shouldTruncateFork(FORK_TRUNCATE_MIN_BYTES, FORK_TRUNCATE_MIN_BYTES / 2), true);
});

test("截断补写只用目标分支的模型设置，不混入其他分支", async (t) => {
  const { cwd, sessionDir } = await scratch(t);
  const manager = SessionManager.create(cwd, sessionDir);
  const filler = "x".repeat(60_000);
  let lastAssistant;
  for (let index = 0; index < 300; index += 1) {
    manager.appendMessage(user(`${index}: ${filler}`));
    lastAssistant = manager.appendMessage(assistant(`${index}: ${filler}`));
  }
  // 目标分支上的模型（接在链上）
  const targetModel = manager.appendModelChange("magpie", "model-target-branch");
  // 另一条分支上换模型：物理位置更靠后，但不在目标叶子的祖先链上
  manager.branch(lastAssistant);
  manager.appendModelChange("magpie", "model-other-branch");
  manager.branch(targetModel);
  // 回到目标分支继续，压缩边界之前那条 foreign model_change 会落在复制区间之外
  const kept = manager.appendMessage(user("kept question"));
  manager.appendMessage(assistant("kept answer"));
  manager.appendCompaction("summary", kept, 100);
  manager.appendMessage(user("after"));
  const leafId = manager.appendMessage(assistant("after answer"));

  const entries = manager.getEntries();
  // 按文件顺序，最后一条是别的分支的设置——这正是不能按文件顺序补写的原因。
  assert.equal(entries.filter((entry) => entry.type === "model_change").at(-1).modelId, "model-other-branch");

  const plan = forkPlanFor(manager.getBranch(leafId));
  const fork = createForkedSession(manager.getSessionFile(), leafId, { entries, ...plan });
  const forked = SessionManager.open(fork.newSessionFile);
  const branch = forked.getBranch(leafId);
  assert.equal(branch.filter((entry) => entry.type === "model_change").at(-1)?.modelId, "model-target-branch");
  assert.equal(
    forked.getEntries().some((entry) => entry.type === "model_change" && entry.modelId === "model-other-branch"),
    false,
    "别的分支的模型设置不应被补写进新会话",
  );
});

test("末条记录超过 64 KB 时大文件 Fork 仍能通过校验", async (t) => {
  const { cwd, sessionDir } = await scratch(t);
  const manager = SessionManager.create(cwd, sessionDir);
  const filler = "y".repeat(60_000);
  for (let index = 0; index < 300; index += 1) {
    manager.appendMessage(user(`${index}: ${filler}`));
    manager.appendMessage(assistant(`${index}: ${filler}`));
  }
  manager.appendMessage(user("最后一问"));
  // 用中文撑到 ~200KB，末行远超旧实现的 64KB 窗口。
  const leafId = manager.appendMessage(assistant("字".repeat(70_000)));
  // 没有压缩边界的会话走整份复制，产物 > 32MB 才会进入轻量校验分支。
  const fork = createForkedSession(manager.getSessionFile(), leafId);
  assert.ok(statSync(fork.newSessionFile).size > 32 * 1024 * 1024);
  const forked = SessionManager.open(fork.newSessionFile);
  assert.equal(forked.getEntry(leafId)?.message.content[0].text.length, 70_000);
});

test("侧聊改写头部时跨块的多字节字符不会被破坏", async (t) => {
  const { cwd, sessionDir } = await scratch(t);
  const manager = SessionManager.create(cwd, sessionDir);
  // ~140KB 的中文 + emoji，必然跨过读取时的 64KB 块边界。
  const longText = "中文🙂".repeat(20_000);
  manager.appendMessage(user(longText));
  manager.appendMessage(assistant("收到"));
  const side = createSideSession(manager.getSessionFile(), manager.getLeafId(), "quoted");
  const sideEntries = lines(side.path);
  assert.equal(sideEntries[0].type, "session");
  assert.equal(sideEntries[1].customType, "pi-web:side");
  assert.equal(sideEntries[2].message.content, longText, "继承的第一条记录必须逐字一致");
});

test("首条用户消息 Fork 沿用源会话的工作目录", async (t) => {
  const { cwd, sessionDir } = await scratch(t);
  const manager = SessionManager.create(cwd, sessionDir);
  const first = manager.appendMessage(user("hello"));
  manager.appendMessage(assistant("hi"));
  // 存活会话会传入 entries（此时没有 sourceManager）：不能退回服务进程的 cwd。
  const entries = manager.getEntries();
  const fork = createForkedSession(manager.getSessionFile(), first, { entries, cut: null });
  assert.equal(SessionManager.open(fork.newSessionFile).getCwd(), cwd);
  assert.equal(SessionManager.open(fork.newSessionFile).getEntries().length, 0);
});

test("末尾记录超过 1 MB 时侧聊仍能读到叶节点并追加边界", async (t) => {
  const { cwd, sessionDir } = await scratch(t);
  const manager = SessionManager.create(cwd, sessionDir);
  manager.appendMessage(user("问题"));
  // 末条记录 1.5 MB：旧的固定 1 MiB 窗口读不到它的开头，会当成损坏或错位。
  manager.appendMessage(assistant("答".repeat(500_000)));
  const side = createSideSession(manager.getSessionFile(), manager.getLeafId(), "quoted");
  const sideManager = SessionManager.open(side.path);
  const leaf = sideManager.getLeafEntry();
  assert.equal(leaf?.type, "custom_message");
  assert.equal(
    sideManager.getBranch(sideManager.getLeafId()).some((entry) => entry.type === "message" && entry.message.role === "assistant"),
    true,
  );
});
