import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createJiti } from "jiti";
import { SessionManager } from "@earendil-works/pi-coding-agent";

// 独立进程与临时 agent 目录，只创建空会话，不调用真实模型或修改用户数据。
const agentDir = mkdtempSync(join(tmpdir(), "pi-web-team-edit-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const runtime = await jiti.import("./team-runtime.ts");
const store = await jiti.import("./teams.ts");
const addons = await jiti.import("./system-prompt-addon.ts");
const reader = await jiti.import("./session-reader.ts");
const { getAllowedFileRoots } = await jiti.import("./file-access.ts");
const { getAdditionalAllowedRoots, normalizeSlashes } = await jiti.import("./allowed-roots.ts");
const { hasTeamRebuildSessionCommit } = await jiti.import("./team-rebuild-session-commit.ts");
test.after(() => rmSync(agentDir, { recursive: true, force: true }));

async function waitForStagedAddon(directory, previousCount) {
  const deadline = Date.now() + 1_000;
  while (readdirSync(directory).length === previousCount && Date.now() < deadline) await delay(10);
  assert.equal(readdirSync(directory).length, previousCount + 1);
}

test("编辑团队实际创建新会话，清理旧角色提示词并保留旧会话，失败不残留孤立会话", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-team-cwd-"));
  const newCwd = mkdtempSync(join(tmpdir(), "pi-web-team-rebuild-cwd-"));
  const rejectedCwd = mkdtempSync(join(tmpdir(), "pi-web-team-rejected-cwd-"));
  for (const directory of [cwd, newCwd, rejectedCwd]) t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = { model: { provider: "openai", modelId: "test-model" }, thinkingLevel: "low" };
  const team = await runtime.provisionTeam({ name: "原团队", cwd, leaderPrompt: "原 leader 职责", ...config });
  const dev = await runtime.provisionTeamMember({ teamId: team.id, name: "dev", prompt: "原开发职责", ...config });
  const oldLeader = team.members[0];
  const oldFiles = await Promise.all([oldLeader, dev].map((member) => reader.resolveSessionPath(member.sessionId)));
  assert.ok(oldFiles.every((path) => path && existsSync(path)));
  const current = store.getTeam(team.id);
  const input = { name: "新团队", prompt: "新目标", cwd: newCwd, leaderName: "new-leader", leaderPrompt: "新职责", expectedUpdatedAt: current.updatedAt, ...config };
  const rebuilt = await runtime.rebuildTeamWithCleanup(team.id, input);
  assert.equal(rebuilt.members.length, 1);
  assert.notEqual(rebuilt.members[0].sessionId, oldLeader.sessionId);
  assert.equal(rebuilt.members[0].name, "new-leader");
  assert.equal(rebuilt.members[0].cwd, newCwd);
  assert.ok(await reader.resolveSessionPath(rebuilt.members[0].sessionId));
  const row = (await reader.listAllSessions({ force: true })).find((item) => item.id === rebuilt.members[0].sessionId);
  assert.equal(row?.requiresTeamRebuildCommit, true);
  assert.ok(store.readCommittedTeamRebuildSessions().has(row.id));
  assert.ok((await getAllowedFileRoots()).has(normalizeSlashes(newCwd)));
  assert.equal(store.findMembershipBySession(dev.sessionId), undefined);
  assert.ok(oldFiles.every((path) => existsSync(path)), "旧会话保留为普通会话");
  const addonFiles = readdirSync(join(agentDir, "pi-web-system-prompt-addon-sessions"));
  assert.ok(addonFiles.length > 0);
  // 通过公开读取接口确认旧职责已经失效，新职责已写入新会话。
  assert.equal(addons.readSessionSystemPromptAddon(oldLeader.sessionId), null);
  assert.equal(addons.readSessionSystemPromptAddon(dev.sessionId), null);
  assert.equal(addons.readSessionSystemPromptAddon(rebuilt.members[0].sessionId).text, "新职责");
  const before = readdirSync(join(agentDir, "sessions"), { recursive: true }).sort();
  await assert.rejects(runtime.rebuildTeamWithCleanup(team.id, input), store.TeamEditConflictError);
  await assert.rejects(runtime.rebuildTeamWithCleanup(team.id, { ...input, cwd: rejectedCwd, expectedUpdatedAt: rebuilt.updatedAt, leaderName: "all" }), /保留字/);
  assert.equal((await getAllowedFileRoots()).has(normalizeSlashes(rejectedCwd)), false);
  assert.deepEqual(readdirSync(join(agentDir, "sessions"), { recursive: true }).sort(), before);
  assert.deepEqual(store.getTeam(team.id), rebuilt);
});

test("团队重建接口必须明确确认，拒绝过期版本，并返回新团队快照", async (t) => {
  const { POST } = await jiti.import("../app/api/teams/[id]/route.ts");
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-team-api-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const team = await runtime.provisionTeam({ name: "接口测试", cwd, model: { provider: "openai", modelId: "test-model" }, thinkingLevel: "low" });
  const { DEFAULT_TEAM_LEADER_PROMPT } = await jiti.import("./team-types.ts");
  assert.equal(team.members[0].prompt, DEFAULT_TEAM_LEADER_PROMPT);
  assert.equal(addons.readSessionSystemPromptAddon(team.members[0].sessionId).text, DEFAULT_TEAM_LEADER_PROMPT);
  const submit = (body) => POST(new Request("http://localhost/api/teams/" + team.id, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }), { params: Promise.resolve({ id: team.id }) });
  const input = { name: "已编辑", cwd, prompt: "", leaderPrompt: "", leaderTitle: "", expectedUpdatedAt: team.updatedAt };
  assert.equal((await submit(input)).status, 400);
  assert.deepEqual(store.getTeam(team.id), team, "没有确认不能修改团队");
  assert.equal((await submit({ ...input, confirmRebuild: true, expectedUpdatedAt: 0 })).status, 409);
  assert.equal((await submit({ ...input, confirmRebuild: true, thinkingLevel: "invalid" })).status, 400);
  await store.createTeamCard(team.id, { title: "保留指派", assignee: team.members[0].name }, "user");
  const before = store.getTeam(team.id);
  const filesBefore = readdirSync(join(agentDir, "sessions"), { recursive: true }).sort();
  const existingFile = join(cwd, "not-a-directory.txt");
  writeFileSync(existingFile, "fixture");
  const invalidCwd = await submit({ ...input, cwd: existingFile, expectedUpdatedAt: before.updatedAt, confirmRebuild: true });
  assert.equal(invalidCwd.status, 400);
  assert.match((await invalidCwd.json()).error, /工作目录必须是目录/);
  assert.deepEqual(store.getTeam(team.id), before);
  assert.deepEqual(readdirSync(join(agentDir, "sessions"), { recursive: true }).sort(), filesBefore);
  const response = await submit({ ...input, expectedUpdatedAt: before.updatedAt, confirmRebuild: true });
  assert.equal(response.status, 200);
  const { team: updated } = await response.json();
  assert.equal(updated.name, "已编辑");
  assert.equal(updated.members[0].title, "", "允许清空职位");
  assert.notEqual(updated.members[0].sessionId, team.members[0].sessionId);
  assert.deepEqual(store.getTeam(team.id), updated);
});

test("并发重建等待版本复查时不发布新会话，冲突后不留下目录授权", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-team-conflict-"));
  const newCwd = mkdtempSync(join(tmpdir(), "pi-web-team-pending-"));
  for (const directory of [cwd, newCwd]) t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = { model: { provider: "openai", modelId: "test-model" }, thinkingLevel: "low" };
  const team = await runtime.provisionTeam({ name: "并发团队", cwd, ...config });
  const sessionsDir = join(agentDir, "sessions");
  const addonsDir = join(agentDir, "pi-web-system-prompt-addon-sessions");
  const originalFiles = readdirSync(sessionsDir, { recursive: true }).sort();
  const originalAddons = readdirSync(addonsDir).sort();
  const locked = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  const concurrent = store.rebuildTeam(team.id, {
    name: "先提交的更改", leader: team.members[0], expectedUpdatedAt: team.updatedAt,
  }, undefined, {
    aroundSave: async (_previous, commit) => {
      locked.resolve();
      await unblock.promise;
      commit();
    },
  });
  await locked.promise;
  const rejected = assert.rejects(runtime.rebuildTeamWithCleanup(team.id, {
    name: "过期的更改", cwd: newCwd, expectedUpdatedAt: team.updatedAt, ...config,
  }), store.TeamEditConflictError);
  // 按快照文件确认待重建请求已准备完毕，并且正等待团队锁。
  let waitingFiles;
  let waitingRoots;
  try {
    await waitForStagedAddon(addonsDir, originalAddons.length);
    waitingFiles = readdirSync(sessionsDir, { recursive: true }).sort();
    waitingRoots = getAdditionalAllowedRoots().has(normalizeSlashes(newCwd));
  } finally {
    unblock.resolve();
    await Promise.all([concurrent, rejected]);
  }
  assert.deepEqual(waitingFiles, originalFiles);
  assert.equal(waitingRoots, false);
  assert.deepEqual(readdirSync(addonsDir).sort(), originalAddons);
  assert.equal((await getAllowedFileRoots()).has(normalizeSlashes(newCwd)), false);
});

test("团队存储恢复后，其他进程仍为已提交的重建会话授权", { timeout: 45_000 }, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-team-committed-"));
  const newCwd = mkdtempSync(join(tmpdir(), "pi-web-team-staged-"));
  const directCwd = mkdtempSync(join(tmpdir(), "pi-web-team-direct-"));
  const legacyCwd = mkdtempSync(join(tmpdir(), "pi-web-team-legacy-commit-"));
  const pendingCwd = mkdtempSync(join(tmpdir(), "pi-web-team-uncommitted-"));
  for (const directory of [cwd, newCwd, directCwd, pendingCwd, legacyCwd]) {
    t.after(() => rmSync(directory, { recursive: true, force: true }));
  }

  const team = await runtime.provisionTeam({ name: "提交前", cwd });
  const directTeam = await runtime.provisionTeam({ name: "正常重建", cwd });
  const rebuilt = await runtime.rebuildTeamWithCleanup(directTeam.id, {
    name: directTeam.name, expectedUpdatedAt: directTeam.updatedAt, cwd: directCwd,
  });
  assert.equal(hasTeamRebuildSessionCommit(rebuilt.members[0].sessionId), true, "正常重建返回前已写入会话凭据");

  function writePendingSession(cwd) {
    const manager = SessionManager.create(cwd);
    mkdirSync(dirname(manager.getSessionFile()), { recursive: true });
    writeFileSync(manager.getSessionFile(), JSON.stringify({
      ...manager.getHeader(), requiresTeamRebuildCommit: true,
    }) + "\n");
    return manager.getSessionId();
  }
  // 模拟只写完会话文件的两个请求，其中一个稍后提交团队，但未写会话凭据。
  const id = writePendingSession(newCwd);
  const pendingId = writePendingSession(pendingCwd);
  const legacyId = writePendingSession(legacyCwd);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { createJiti } from "jiti";
    import { join } from "node:path";
    const jiti = createJiti(join(process.cwd(), "package.json"), { tsconfigPaths: true });
    const { getAllowedFileRoots, normalizeSlashes } = await jiti.import("./lib/file-access.ts");
    process.on("message", async () => {
      // 只跳过五秒权限缓存，保留另一进程实际已扫描的会话缓存。
      globalThis.__piAllowedRootsCache = undefined;
      const roots = await getAllowedFileRoots();
      process.send(process.argv.slice(1).map((cwd) => roots.has(normalizeSlashes(cwd))));
    });
  `, cwd, newCwd, directCwd, pendingCwd, legacyCwd], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => child.kill());
  async function readInOtherProcess() {
    const reply = once(child, "message", { signal: AbortSignal.timeout(30_000) });
    child.send("read");
    const [roots] = await reply;
    return roots;
  }
  assert.deepEqual(await readInOtherProcess(), [true, false, true, false, false]);

  // 旧版本只把提交证明写到团队文件。启动迁移须在首次目录检查前完成。
  const teamsPath = store.getTeamsPath();
  const legacyStore = JSON.parse(readFileSync(teamsPath, "utf8"));
  legacyStore.committedRebuildSessions.push(legacyId);
  writeFileSync(teamsPath, JSON.stringify(legacyStore));
  assert.equal(hasTeamRebuildSessionCommit(legacyId), false);
  await store.recoverTeamRebuildCommits();
  assert.equal(hasTeamRebuildSessionCommit(legacyId), true);

  await store.rebuildTeam(team.id, {
    name: "已提交", expectedUpdatedAt: team.updatedAt,
    leader: { sessionId: id, name: "leader", cwd: newCwd },
  });
  assert.equal(hasTeamRebuildSessionCommit(id), false);
  await runtime.disbandTeamWithCleanup(team.id);

  // 当前重建在会话凭据补写前发生损坏恢复，首次授权只能依靠恢复记录。
  writeFileSync(teamsPath, "{");
  const replacement = await runtime.provisionTeam({ name: "恢复后的团队", cwd });
  assert.deepEqual(store.listTeams().map((entry) => entry.id), [replacement.id]);
  assert.ok(readdirSync(agentDir).some((name) => name.startsWith("pi-web-teams.json.corrupt-")));
  assert.equal(hasTeamRebuildSessionCommit(id), false);
  assert.deepEqual(await readInOtherProcess(), [true, true, true, false, true]);
  assert.equal(hasTeamRebuildSessionCommit(id), true, "另一进程凭恢复记录补写了会话凭据");
  assert.equal(hasTeamRebuildSessionCommit(pendingId), false);
});

test("提示词锁等待期间目录被替换时保留原团队与指派", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-team-keep-"));
  const newCwd = mkdtempSync(join(tmpdir(), "pi-web-team-removed-cwd-"));
  for (const directory of [cwd, newCwd]) t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = { model: { provider: "openai", modelId: "test-model" }, thinkingLevel: "low" };
  const team = await runtime.provisionTeam({ name: "保留团队", cwd, leaderPrompt: "原职责", ...config });
  const leader = team.members[0];
  await store.createTeamCard(team.id, { title: "保留卡片", assignee: leader.name }, "user");
  const original = store.getTeam(team.id);
  const sessionsDir = join(agentDir, "sessions");
  const addonsDir = join(agentDir, "pi-web-system-prompt-addon-sessions");
  const originalFiles = readdirSync(sessionsDir, { recursive: true }).sort();
  const originalAddons = readdirSync(addonsDir).sort();
  const locked = Promise.withResolvers();
  const release = Promise.withResolvers();
  const holding = addons.withSessionSystemPromptAddonLock(leader.sessionId, () => {
    locked.resolve();
    return release.promise;
  });
  await locked.promise;
  // 锁目录可能同时出现在快照目录里，取锁后再计数。
  const addonCountWithLock = readdirSync(addonsDir).length;
  const rebuild = assert.rejects(runtime.rebuildTeamWithCleanup(team.id, {
    name: "应被拒绝", cwd: newCwd, expectedUpdatedAt: original.updatedAt, ...config,
  }), /工作目录必须是目录/);
  try {
    await waitForStagedAddon(addonsDir, addonCountWithLock);
    rmSync(newCwd, { recursive: true });
    writeFileSync(newCwd, "路径已改成普通文件");
  } finally {
    release.resolve();
    await Promise.all([holding, rebuild]);
  }
  assert.deepEqual(store.getTeam(team.id), original);
  assert.equal(addons.readSessionSystemPromptAddon(leader.sessionId).text, "原职责");
  assert.deepEqual(readdirSync(sessionsDir, { recursive: true }).sort(), originalFiles);
  assert.deepEqual(readdirSync(addonsDir).sort(), originalAddons);
  assert.equal((await getAllowedFileRoots()).has(normalizeSlashes(newCwd)), false);
});

test("成员工具档位写进会话记录：configured 不写、改档追加记录、回到 configured 追加 cleared", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-team-tools-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const team = await runtime.provisionTeam({ name: "工具组", cwd, tools: "read-only" });
  const idle = await runtime.provisionTeamMember({ teamId: team.id, name: "idle", cwd });
  const toolSelectionEntries = async (sessionId) => {
    const path = await reader.resolveSessionPath(sessionId);
    return readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      .filter((entry) => entry.type === "custom" && entry.customType === "pi-web:tool-selection")
      .map((entry) => entry.data);
  };

  assert.deepEqual(await toolSelectionEntries(team.members[0].sessionId), [{ version: 1, tools: ["read", "grep", "find", "ls"] }]);
  assert.deepEqual(await toolSelectionEntries(idle.sessionId), [], "configured 不写记录，跟随 settings.json");
  assert.equal(store.getTeam(team.id).members.find((member) => member.id === idle.id).tools, undefined);

  // 没有存活实例时只写会话记录，不启动成员会话
  await runtime.updateTeamMemberTools(team.id, idle.id, "full");
  assert.equal(store.getTeam(team.id).members.find((member) => member.id === idle.id).tools, "full");
  assert.deepEqual((await toolSelectionEntries(idle.sessionId)).at(-1), {
    version: 1,
    tools: ["bash", "read", "edit", "write", "grep", "find", "ls"],
  });

  await runtime.updateTeamMemberTools(team.id, idle.id, "configured");
  assert.equal(store.getTeam(team.id).members.find((member) => member.id === idle.id).tools, undefined);
  assert.deepEqual((await toolSelectionEntries(idle.sessionId)).at(-1), { version: 1, cleared: true }, "cleared 撤销之前的钉死");
});

test("成员 PATCH：工具档位可改、回到 configured 清空记录、非法值拒绝", async (t) => {
  const { PATCH } = await jiti.import("../app/api/teams/[id]/members/[memberId]/route.ts");
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-team-patch-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const team = await runtime.provisionTeam({ name: "接口工具组", cwd });
  const dev = await runtime.provisionTeamMember({ teamId: team.id, name: "dev", cwd });
  const patch = (body) => PATCH(new Request(`http://localhost/api/teams/${team.id}/members/${dev.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }), { params: Promise.resolve({ id: team.id, memberId: dev.id }) });

  const applied = await patch({ tools: "read-only" });
  assert.equal(applied.status, 200);
  const appliedBody = await applied.json();
  assert.equal(appliedBody.toolsApplied, "persisted");
  assert.equal(appliedBody.member.tools, "read-only");
  assert.equal(store.getTeam(team.id).members.find((member) => member.id === dev.id).tools, "read-only");

  const cleared = await patch({ tools: "configured" });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).member.tools, undefined);

  assert.equal((await patch({ tools: "none" })).status, 400, "Chat only 不在这四档里");
});

test("成员 PATCH：资料非法时先拒绝，工具不与资料一起生效", async (t) => {
  const { PATCH } = await jiti.import("../app/api/teams/[id]/members/[memberId]/route.ts");
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-team-patch-invalid-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const team = await runtime.provisionTeam({ name: "校验顺序组", cwd });
  const dev = await runtime.provisionTeamMember({ teamId: team.id, name: "dev", cwd });
  const entriesOf = async () => {
    const path = await reader.resolveSessionPath(dev.sessionId);
    return readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      .filter((entry) => entry.type === "custom" && entry.customType === "pi-web:tool-selection");
  };
  const before = (await entriesOf()).length;

  const rejected = await PATCH(new Request(`http://localhost/api/teams/${team.id}/members/${dev.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "all", tools: "full" }),
  }), { params: Promise.resolve({ id: team.id, memberId: dev.id }) });

  assert.equal(rejected.status, 400);
  assert.match((await rejected.json()).error, /保留字/);
  assert.equal((await entriesOf()).length, before, "资料校验失败不能先放开工具");
  assert.equal(store.getTeam(team.id).members.find((member) => member.id === dev.id).tools, undefined);
});

test("团队记录只是缓存：以会话实际档位为准，落后时被写入修正", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-team-tools-cache-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const team = await runtime.provisionTeam({ name: "缓存组", cwd });
  const dev = await runtime.provisionTeamMember({ teamId: team.id, name: "dev", cwd });
  const lastSelection = async () => {
    const path = await reader.resolveSessionPath(dev.sessionId);
    return readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      .filter((entry) => entry.type === "custom" && entry.customType === "pi-web:tool-selection").at(-1)?.data;
  };

  // 会话被改成 full（等同成员在输入栏换成 full），团队记录仍是 read-only：Leader 要求 read-only 必须生效。
  await runtime.applyTeamMemberTools(dev.sessionId, "full");
  await store.updateTeamMember(team.id, dev.id, { tools: "read-only" });
  const restored = await runtime.updateTeamMemberTools(team.id, dev.id, "read-only");
  assert.notEqual(restored.applied, "unchanged", "不能因为记录一样就跳过");
  assert.deepEqual(await lastSelection(), { version: 1, tools: ["read", "grep", "find", "ls"] });

  // 反过来：会话已经是 read-only、记录落后成 full，只补记录不再追加会话条目。
  await store.updateTeamMember(team.id, dev.id, { tools: "full" });
  const healed = await runtime.updateTeamMemberTools(team.id, dev.id, "read-only");
  assert.equal(healed.applied, "unchanged");
  assert.equal(store.getTeam(team.id).members.find((member) => member.id === dev.id).tools, "read-only");
  assert.deepEqual(await lastSelection(), { version: 1, tools: ["read", "grep", "find", "ls"] });
});

test("输入栏改工具后同步团队记录，Chat only 不写进记录", async (t) => {
  const toolSelection = await jiti.import("./session-tool-selection.ts");
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-team-tools-sync-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const team = await runtime.provisionTeam({ name: "同步组", cwd });
  const dev = await runtime.provisionTeamMember({ teamId: team.id, name: "dev", cwd });
  const recordOf = () => store.getTeam(team.id).members.find((member) => member.id === dev.id).tools;

  await runtime.applyTeamMemberTools(dev.sessionId, "full");
  await runtime.syncTeamMemberToolsFromSession(dev.sessionId);
  assert.equal(recordOf(), "full");

  toolSelection.appendSessionToolSelection(
    SessionManager.open(await reader.resolveSessionPath(dev.sessionId)),
    [],
  );
  await runtime.syncTeamMemberToolsFromSession(dev.sessionId);
  assert.equal(recordOf(), "full", "Chat only 会让成员会话不加载扩展，团队侧不记录这一档");
});

test("工具写入与启动共用生命周期仲裁：启动任务结束前不写会话", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-team-tools-start-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const team = await runtime.provisionTeam({ name: "启动仲裁组", cwd });
  const dev = await runtime.provisionTeamMember({ teamId: team.id, name: "dev", cwd });
  const entriesOf = async () => {
    const path = await reader.resolveSessionPath(dev.sessionId);
    return readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      .filter((entry) => entry.type === "custom" && entry.customType === "pi-web:tool-selection");
  };
  const before = (await entriesOf()).length;
  const gate = Promise.withResolvers();
  globalThis.__piStartLocks ??= new Map();
  globalThis.__piStartLocks.set(dev.sessionId, gate.promise);
  t.after(() => globalThis.__piStartLocks.delete(dev.sessionId));

  const applying = runtime.applyTeamMemberTools(dev.sessionId, "read-only");
  await delay(20);
  assert.equal((await entriesOf()).length, before, "启动中的实例已经读过旧名单，先等它结束");

  gate.resolve({});
  globalThis.__piStartLocks.delete(dev.sessionId);
  await applying;
  assert.equal((await entriesOf()).length, before + 1);
});
