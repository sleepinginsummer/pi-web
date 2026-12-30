import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createJiti } from "jiti";

const agentDir = mkdtempSync(join(tmpdir(), "pi-web-team-control-agent-"));
const workDir = mkdtempSync(join(tmpdir(), "pi-web-team-control-cwd-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

const jiti = createJiti(import.meta.url, { alias: { "@": dirname(import.meta.dirname) } });
const store = await jiti.import("./teams.ts");
const runtime = await jiti.import("./team-runtime.ts");
const ext = await jiti.import("./team-extension.ts");
const attention = await jiti.import("./attention-events.ts");
const rpcManager = await jiti.import("./rpc-manager.ts");
const reader = await jiti.import("./session-reader.ts");
const trash = await jiti.import("./trash.ts");
const addon = await jiti.import("./system-prompt-addon.ts");

function makeFakeSession({ sessionId, cwd, running = false, model, thinkingLevel = "medium" }) {
  const sentCommands = [];
  const sentMessages = [];
  const lifecycle = [];
  let isRunning = running;
  let alive = true;
  let currentModel = model ?? { provider: "openai", id: "gpt-4.1" };
  let currentThinking = thinkingLevel;

  const wrapper = {
    sessionId,
    cwd,
    isAlive: () => alive,
    diskFreshness: () => "current",
    waitUntilReady: async () => undefined,
    isRunning: () => isRunning,
    shutdown: async () => {
      lifecycle.push("shutdown");
      alive = false;
    },
    send: async (cmd) => {
      sentCommands.push(cmd);
      if (cmd.type === "set_model") {
        currentModel = { provider: cmd.provider, id: cmd.modelId };
        // 模拟切模型时自动重置默认思考强度，验证后续 set_thinking_level 会覆盖它
        currentThinking = "low";
        return currentModel;
      }
      if (cmd.type === "set_thinking_level") {
        currentThinking = cmd.level;
        return null;
      }
      if (cmd.type === "abort") {
        lifecycle.push("abort");
        isRunning = false;
        return null;
      }
      return null;
    },
    inner: {
      get model() {
        return currentModel;
      },
      agent: {
        state: {
          get thinkingLevel() {
            return currentThinking;
          },
        },
      },
      sendCustomMessage: async (msg, opts) => {
        sentMessages.push({ msg, opts });
      },
    },
  };

  return { wrapper, sentCommands, sentMessages, lifecycle };
}

test.after(() => {
  rmSync(agentDir, { recursive: true, force: true });
  rmSync(workDir, { recursive: true, force: true });
});

test("updateTeamMemberSessionConfig 先切模型再切思考强度，并返回生效状态", async (t) => {
  const sessions = (globalThis.__piSessions ??= new Map());
  const fake = makeFakeSession({ sessionId: "s-model-1", cwd: workDir, running: true });
  sessions.set("s-model-1", fake.wrapper);
  t.after(() => sessions.delete("s-model-1"));

  const result = await runtime.updateTeamMemberSessionConfig("s-model-1", {
    model: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
    thinkingLevel: "high",
  });

  assert.deepEqual(
    fake.sentCommands.map((cmd) => cmd.type),
    ["set_model", "set_thinking_level"],
    "同时指定模型和思考强度时必须先切模型再切思考强度",
  );
  assert.deepEqual(result.model, { provider: "anthropic", modelId: "claude-sonnet-4-5" });
  assert.equal(result.thinkingLevel, "high");
  assert.equal(result.wasRunning, true);
});

test("pauseTeamMember 中断运行中成员，resumeTeamMember 仅在传入 message 时唤醒", async (t) => {
  const team = await store.createTeam({
    name: "暂停测试组",
    leader: { sessionId: "s-leader-p", name: "leader", title: "Leader", cwd: workDir },
  });
  const leader = team.members[0];
  const dev = await store.addTeamMember(team.id, {
    sessionId: "s-dev-p",
    name: "dev-1",
    title: "开发",
    cwd: workDir,
  });

  const sessions = (globalThis.__piSessions ??= new Map());
  const devFake = makeFakeSession({ sessionId: dev.sessionId, cwd: workDir, running: true });
  sessions.set(dev.sessionId, devFake.wrapper);
  t.after(() => sessions.delete(dev.sessionId));

  // 暂停：落盘 paused 并以 keepQueue: true 模式 abort 正在运行的会话，避免丢失用户排队消息
  const pauseRes = await runtime.pauseTeamMember(team.id, dev.id, { reason: "先停一下换模型" });
  assert.equal(pauseRes.aborted, true);
  assert.equal(pauseRes.alreadyPaused, false);
  assert.equal(pauseRes.member.paused, true);
  assert.equal(pauseRes.member.pausedReason, "先停一下换模型");
  assert.deepEqual(devFake.sentCommands, [{ type: "abort", keepQueue: true }]);

  // 不传 message 恢复：只清暂停状态，不发消息唤醒
  const resumeQuiet = await runtime.resumeTeamMember(team.id, dev.id, { fromLeader: leader });
  assert.equal(resumeQuiet.wasPaused, true);
  assert.equal(resumeQuiet.woke, false);
  assert.equal(resumeQuiet.member.paused, undefined);
  assert.equal(devFake.sentMessages.length, 0);

  // 再次暂停后带 message 恢复：应唤醒目标成员
  await runtime.pauseTeamMember(team.id, dev.id);
  const resumeWithMsg = await runtime.resumeTeamMember(team.id, dev.id, {
    fromLeader: leader,
    message: "已切到高思考模型，请继续排查",
  });
  assert.equal(resumeWithMsg.wasPaused, true);
  assert.equal(resumeWithMsg.woke, true);
  assert.equal(devFake.sentMessages.length, 1);
  assert.match(devFake.sentMessages[0].msg.content, /已恢复你的工作/);
  assert.match(devFake.sentMessages[0].msg.content, /已切到高思考模型，请继续排查/);
});

test("向已暂停成员发 team_send 或流转 review 时拒绝投递并告知 Leader 决定", async (t) => {
  const team = await store.createTeam({
    name: "拦截测试组",
    leader: { sessionId: "s-leader-b", name: "leader", title: "Leader", cwd: workDir },
  });
  const leader = team.members[0];
  const dev = await store.addTeamMember(team.id, { sessionId: "s-dev-b", name: "dev-1", title: "开发", cwd: workDir });
  const reviewer = await store.addTeamMember(team.id, { sessionId: "s-rev-b", name: "rev-1", title: "审核", cwd: workDir });

  const sessions = (globalThis.__piSessions ??= new Map());
  const leaderFake = makeFakeSession({ sessionId: leader.sessionId, cwd: workDir });
  const reviewerFake = makeFakeSession({ sessionId: reviewer.sessionId, cwd: workDir });
  sessions.set(leader.sessionId, leaderFake.wrapper);
  sessions.set(reviewer.sessionId, reviewerFake.wrapper);
  t.after(() => {
    sessions.delete(leader.sessionId);
    sessions.delete(reviewer.sessionId);
  });

  await runtime.pauseTeamMember(team.id, reviewer.id, { reason: "临时挂起" });
  const latestTeam = store.getTeam(team.id);

  // 1. 普通成员给已暂停成员发消息 -> 拒绝投递给目标，并通知 Leader
  await assert.rejects(
    runtime.sendTeamMessage({
      team: latestTeam,
      from: dev,
      toNameOrId: reviewer.name,
      message: "代码改好了请帮忙看看",
      currentHop: 0,
    }),
    /已被 Leader 暂停.*系统已通知 Leader/,
  );
  assert.equal(reviewerFake.sentMessages.length, 0, "绝不能唤醒已暂停成员");
  assert.equal(leaderFake.sentMessages.length, 1, "必须告知 Leader 让 Leader 决定");
  assert.match(leaderFake.sentMessages[0].msg.content, /团队暂停拦截通知/);
  assert.match(leaderFake.sentMessages[0].msg.content, /rev-1/);
  assert.match(leaderFake.sentMessages[0].msg.content, /代码改好了请帮忙看看/);

  // 2. Leader 自己发给已暂停成员 -> 直接提示先恢复，不再重复给自己发通知
  await assert.rejects(
    runtime.sendTeamMessage({
      team: latestTeam,
      from: leader,
      toNameOrId: reviewer.name,
      message: "测试直接发",
      currentHop: 0,
    }),
    /team_member_resume/,
  );
  assert.equal(reviewerFake.sentMessages.length, 0);
  assert.equal(leaderFake.sentMessages.length, 1);

  // 3. 卡片流转到 review 且审核人已暂停 -> 不唤醒审核人，通知 Leader 决定
  const card = await store.createTeamCard(team.id, {
    title: "支付对账",
    assignee: dev.name,
    reviewer: reviewer.name,
    status: "review",
  }, dev.id);
  const reviewNotify = await runtime.notifyCardReviewer({
    team: store.getTeam(team.id),
    card,
    actorName: dev.name,
    actorId: dev.id,
    note: "单测通过",
    currentHop: 0,
  });
  assert.equal(reviewNotify.notified, false);
  assert.match(reviewNotify.error ?? "", /已告知 Leader 决定/);
  assert.equal(reviewerFake.sentMessages.length, 0);
  assert.equal(leaderFake.sentMessages.length, 2);
  assert.match(leaderFake.sentMessages[1].msg.content, /支付对账/);
});

test("Leader 主动触发 pi-web 通知，且仅普通成员抑制完成通知", async () => {
  const received = [];
  const unsub = attention.subscribeAttentionEvents((event) => received.push(event));
  try {
    attention.publishUserNotificationEvent("s-leader-notify", {
      title: "团队「核心组」",
      body: "所有测试已通过，请验收",
    });
  } finally {
    unsub();
  }
  assert.equal(received.length, 1);
  assert.equal(received[0].kind, "notify");
  assert.equal(received[0].sessionId, "s-leader-notify");
  assert.equal(received[0].title, "团队「核心组」");
  assert.equal(received[0].body, "所有测试已通过，请验收");
  assert.ok(ext.TEAM_LEADER_TOOL_NAMES.includes("team_notify_user"));
  assert.ok(ext.TEAM_LEADER_TOOL_NAMES.includes("team_member_archive"));

  const team = await runtime.provisionTeam({
    name: "通知过滤组",
    cwd: workDir,
    leaderName: "leader",
  });
  const leader = team.members[0];
  const dev = await runtime.provisionTeamMember({
    teamId: team.id,
    name: "dev-notify",
    title: "开发",
    cwd: workDir,
  });

  const suppressed = new Set(rpcManager.getCompletionNotificationSuppressedRpcSessionIds());
  assert.equal(suppressed.has(dev.sessionId), true, "普通团队成员必须抑制 pi-web 完成通知");
  assert.equal(suppressed.has(leader.sessionId), false, "Leader 不应被当作普通成员抑制完成通知");
});

test("archiveTeamMemberSession 先 stop 再归档成员，并支持单点归档 Leader 原地换新会话", async (t) => {
  const team = await runtime.provisionTeam({
    name: "归档测试组",
    cwd: workDir,
    leaderName: "leader",
  });
  const leader = team.members[0];
  const dev = await runtime.provisionTeamMember({
    teamId: team.id,
    name: "dev-arch",
    title: "开发",
    cwd: workDir,
  });
  const devPath = await reader.resolveSessionPath(dev.sessionId);
  const leaderPath = await reader.resolveSessionPath(leader.sessionId);
  assert.ok(devPath && existsSync(devPath));
  assert.ok(leaderPath && existsSync(leaderPath));

  const sessions = (globalThis.__piSessions ??= new Map());
  const devFake = makeFakeSession({ sessionId: dev.sessionId, cwd: workDir, running: true });
  const leaderFake = makeFakeSession({ sessionId: leader.sessionId, cwd: workDir, running: true });
  sessions.set(dev.sessionId, devFake.wrapper);
  sessions.set(leader.sessionId, leaderFake.wrapper);
  t.after(() => {
    sessions.delete(dev.sessionId);
    sessions.delete(leader.sessionId);
  });

  // Leader 工具默认不允许归档自己
  await assert.rejects(runtime.archiveTeamMemberSession(team.id, leader.id), /leader 不能归档自己/);

  // 归档普通成员：先 abort 再 shutdown，移出团队并移入回收站
  const devArchive = await runtime.archiveTeamMemberSession(team.id, dev.id);
  assert.equal(devArchive.archived, true);
  assert.deepEqual(devFake.lifecycle, ["abort", "shutdown"]);
  assert.equal(existsSync(devPath), false);
  assert.equal(store.getTeam(team.id).members.some((m) => m.id === dev.id), false);

  // 侧栏单点归档 Leader（allowLeader: true）：旧对话先 abort + shutdown + 进回收站，原地换新会话
  const leaderArchive = await runtime.archiveTeamMemberSession(team.id, leader.id, { allowLeader: true });
  assert.equal(leaderArchive.archived, true);
  assert.equal(leaderArchive.archivedSessionId, leader.sessionId);
  assert.ok(leaderArchive.replacementMember);
  assert.notEqual(leaderArchive.replacementMember.sessionId, leader.sessionId);
  assert.deepEqual(leaderFake.lifecycle, ["abort", "shutdown"]);
  assert.equal(existsSync(leaderPath), false);
  const updatedTeam = store.getTeam(team.id);
  assert.equal(updatedTeam.members[0].sessionId, leaderArchive.replacementMember.sessionId);
  const newLeaderPath = await reader.resolveSessionPath(leaderArchive.replacementMember.sessionId);
  assert.ok(newLeaderPath && existsSync(newLeaderPath));
});

test("disbandTeamWithCleanup 支持归档与永久删除两种解散模式", async () => {
  // 模式 1：archive（进回收站）
  const teamArchive = await runtime.provisionTeam({ name: "解散归档组", cwd: workDir });
  const m1 = await runtime.provisionTeamMember({ teamId: teamArchive.id, name: "m1", cwd: workDir });
  const pLeader1 = await reader.resolveSessionPath(teamArchive.members[0].sessionId);
  const pM1 = await reader.resolveSessionPath(m1.sessionId);
  const trashCountBefore = trash.listTrashedSessions().length;

  const archiveDisband = await runtime.disbandTeamWithCleanup(teamArchive.id, { sessionAction: "archive" });
  assert.equal(store.getTeam(teamArchive.id), undefined);
  assert.equal(existsSync(pLeader1), false);
  assert.equal(existsSync(pM1), false);
  assert.equal(archiveDisband.succeededSessionIds.length, 2);
  assert.equal(archiveDisband.failedSessions.length, 0);
  assert.equal(trash.listTrashedSessions().length, trashCountBefore + 2);

  // 模式 2：permanent（直接删除，不进回收站）
  const teamDelete = await runtime.provisionTeam({ name: "解散直删组", cwd: workDir });
  const m2 = await runtime.provisionTeamMember({ teamId: teamDelete.id, name: "m2", cwd: workDir });
  const pLeader2 = await reader.resolveSessionPath(teamDelete.members[0].sessionId);
  const pM2 = await reader.resolveSessionPath(m2.sessionId);
  const trashCountBeforePermanent = trash.listTrashedSessions().length;

  const permanentDisband = await runtime.disbandTeamWithCleanup(teamDelete.id, { sessionAction: "permanent" });
  assert.equal(store.getTeam(teamDelete.id), undefined);
  assert.equal(existsSync(pLeader2), false);
  assert.equal(existsSync(pM2), false);
  assert.equal(permanentDisband.succeededSessionIds.length, 2);
  assert.equal(permanentDisband.failedSessions.length, 0);
  assert.equal(trash.listTrashedSessions().length, trashCountBeforePermanent);
});

test("回归[P2]：等待会话初始化期间被暂停，放行后拦截投递并通知 Leader（team_send 与 review 通知）", async (t) => {
  const team = await store.createTeam({
    name: "并发暂停组",
    leader: { sessionId: "s-leader-race", name: "leader", title: "Leader", cwd: workDir },
  });
  const leader = team.members[0];
  const dev = await store.addTeamMember(team.id, { sessionId: "s-dev-race", name: "dev-race", title: "开发", cwd: workDir });
  const rev = await store.addTeamMember(team.id, { sessionId: "s-rev-race", name: "rev-race", title: "审核", cwd: workDir });

  let releaseInit;
  const initBarrier = new Promise((resolve) => { releaseInit = resolve; });

  const sessions = (globalThis.__piSessions ??= new Map());
  const leaderFake = makeFakeSession({ sessionId: leader.sessionId, cwd: workDir });
  const revFake = makeFakeSession({ sessionId: rev.sessionId, cwd: workDir });
  revFake.wrapper.waitUntilReady = () => initBarrier;
  sessions.set(leader.sessionId, leaderFake.wrapper);
  sessions.set(rev.sessionId, revFake.wrapper);
  t.after(() => {
    sessions.delete(leader.sessionId);
    sessions.delete(rev.sessionId);
  });

  // 1. 发起 team_send，卡在 waitUntilReady()
  const sendPromise = runtime.sendTeamMessage({
    team: store.getTeam(team.id),
    from: dev,
    toNameOrId: rev.name,
    message: "初始化期间发出的消息",
    currentHop: 0,
  });

  // 2. 同时发起 review 审核通知，也卡在 waitUntilReady()
  const card = await store.createTeamCard(team.id, {
    title: "并发审核卡",
    assignee: dev.name,
    reviewer: rev.name,
    status: "review",
  }, dev.id);
  const reviewPromise = runtime.notifyCardReviewer({
    team: store.getTeam(team.id),
    card,
    actorName: dev.name,
    actorId: dev.id,
    currentHop: 0,
  });

  // 3. 在初始化完成前由 Leader 暂停目标成员，随后放行初始化
  await runtime.pauseTeamMember(team.id, rev.id, { reason: "紧急暂停" });
  releaseInit();

  await assert.rejects(sendPromise, /已被 Leader 暂停.*系统已通知 Leader/);
  const reviewRes = await reviewPromise;
  assert.equal(reviewRes.notified, false);
  assert.match(reviewRes.error ?? "", /审核人已暂停/);
  assert.equal(revFake.sentMessages.length, 0, "初始化放行后绝不能投递给已暂停成员");
  assert.equal(leaderFake.sentMessages.length, 2, "两次在途拦截都应通知 Leader");
});

test("回归[P2]：resumeTeamMember 禁止恢复 Leader/自身，且已暂停校验不受消息链跳数影响", async (t) => {
  const team = await store.createTeam({
    name: "防循环组",
    leader: { sessionId: "s-leader-loop", name: "leader", title: "Leader", cwd: workDir },
  });
  const leader = team.members[0];
  const dev = await store.addTeamMember(team.id, { sessionId: "s-dev-loop", name: "dev-loop", title: "开发", cwd: workDir });

  const sessions = (globalThis.__piSessions ??= new Map());
  const leaderFake = makeFakeSession({ sessionId: leader.sessionId, cwd: workDir });
  const devFake = makeFakeSession({ sessionId: dev.sessionId, cwd: workDir });
  sessions.set(leader.sessionId, leaderFake.wrapper);
  sessions.set(dev.sessionId, devFake.wrapper);
  t.after(() => {
    sessions.delete(leader.sessionId);
    sessions.delete(dev.sessionId);
  });

  // 禁止恢复 Leader / 自己
  await assert.rejects(
    runtime.resumeTeamMember(team.id, leader.id, { fromLeader: leader, message: "唤醒自己" }),
    /leader 不能被暂停或恢复/,
  );
  assert.equal(leaderFake.sentMessages.length, 0);

  // 未暂停成员不允许借 resume + message 绕过 team_send
  await assert.rejects(
    runtime.resumeTeamMember(team.id, dev.id, { fromLeader: leader, message: "偷发消息" }),
    /未处于暂停状态/,
  );
  assert.equal(devFake.sentMessages.length, 0);

  // 消息链再长也不再拦截恢复：hop: 100 只累计跳数，继续指令照常送达
  await runtime.pauseTeamMember(team.id, dev.id);
  const longChain = await runtime.resumeTeamMember(team.id, dev.id, { fromLeader: leader, message: "超长链消息", currentHop: 100 });
  assert.equal(longChain.woke, true);
  assert.equal(devFake.sentMessages.length, 1);
  assert.match(devFake.sentMessages[0].msg.content, /超长链消息/);
  assert.ok(!store.getTeam(team.id).members.find((m) => m.id === dev.id).paused, "恢复后不应再带暂停标记");
});

test("回归[P2]：解散团队时成员会话处理失败不吞错，精确返回成功项与失败项", async (t) => {
  const team = await runtime.provisionTeam({ name: "部分失败组", cwd: workDir });
  const leader = team.members[0];
  const dev = await runtime.provisionTeamMember({ teamId: team.id, name: "dev-fail", cwd: workDir });
  const leaderPath = await reader.resolveSessionPath(leader.sessionId);
  const devPath = await reader.resolveSessionPath(dev.sessionId);

  const sessions = (globalThis.__piSessions ??= new Map());
  const failingFake = makeFakeSession({ sessionId: dev.sessionId, cwd: workDir });
  failingFake.wrapper.shutdown = async () => {
    throw new Error("模拟 shutdown 失败");
  };
  sessions.set(dev.sessionId, failingFake.wrapper);
  t.after(() => sessions.delete(dev.sessionId));

  const res = await runtime.disbandTeamWithCleanup(team.id, { sessionAction: "archive" });
  assert.equal(store.getTeam(team.id), undefined);
  assert.deepEqual(res.succeededSessionIds, [leader.sessionId], "仅返回真正成功的会话 ID");
  assert.equal(res.failedSessions.length, 1);
  assert.equal(res.failedSessions[0].sessionId, dev.sessionId);
  assert.equal(res.failedSessions[0].memberName, "dev-fail");
  assert.match(res.failedSessions[0].error, /模拟 shutdown 失败/);
  assert.equal(existsSync(leaderPath), false, "成功的 leader 会话已移入回收站");
  assert.equal(existsSync(devPath), true, "失败的成员会话仍保留在磁盘上供重试");
});

test("成员归档失败时保留成员、卡片指派和职责快照，修复原因后可重试", async (t) => {
  const team = await runtime.provisionTeam({ name: "归档失败回滚组", cwd: workDir });
  const member = await runtime.provisionTeamMember({ teamId: team.id, name: "worker-rollback", prompt: "保留职责", cwd: workDir });
  await store.createTeamCard(team.id, { title: "保留指派", assignee: member.id, reviewer: member.id }, team.members[0].id);
  const before = store.getTeam(team.id);
  const addon = await jiti.import("./system-prompt-addon.ts");
  const beforeAddon = addon.readSessionSystemPromptAddon(member.sessionId);
  const sessionPath = await reader.resolveSessionPath(member.sessionId);
  const sessions = (globalThis.__piSessions ??= new Map());
  const fake = makeFakeSession({ sessionId: member.sessionId, cwd: workDir });
  fake.wrapper.shutdown = async () => { throw new Error("归档前关闭失败"); };
  sessions.set(member.sessionId, fake.wrapper);
  t.after(() => sessions.delete(member.sessionId));
  await assert.rejects(runtime.archiveTeamMemberSession(team.id, member.id), /归档前关闭失败/);
  assert.deepEqual(store.getTeam(team.id), before);
  assert.deepEqual(addon.readSessionSystemPromptAddon(member.sessionId), beforeAddon);
  assert.equal(existsSync(sessionPath), true);
  sessions.delete(member.sessionId);
  const retried = await runtime.archiveTeamMemberSession(team.id, member.id);
  assert.equal(retried.archived, true);
  assert.equal(store.getTeam(team.id).members.some((item) => item.id === member.id), false);
});

test("Leader 归档失败时保留原会话绑定与职责，不遗留替换会话", async (t) => {
  const team = await runtime.provisionTeam({ name: "Leader 归档失败组", cwd: workDir, leaderPrompt: "原 Leader 职责" });
  const leader = team.members[0];
  const before = store.getTeam(team.id);
  const beforeSessions = (await reader.listAllSessions({ force: true })).map((session) => session.id).sort();
  const addon = await jiti.import("./system-prompt-addon.ts");
  const beforeAddon = addon.readSessionSystemPromptAddon(leader.sessionId);
  const sessions = (globalThis.__piSessions ??= new Map());
  const fake = makeFakeSession({ sessionId: leader.sessionId, cwd: workDir });
  fake.wrapper.shutdown = async () => { throw new Error("Leader 关闭失败"); };
  sessions.set(leader.sessionId, fake.wrapper);
  t.after(() => sessions.delete(leader.sessionId));
  await assert.rejects(runtime.archiveTeamMemberSession(team.id, leader.id, { allowLeader: true }), /Leader 关闭失败/);
  assert.deepEqual(store.getTeam(team.id), before);
  assert.deepEqual(addon.readSessionSystemPromptAddon(leader.sessionId), beforeAddon);
  assert.deepEqual((await reader.listAllSessions({ force: true })).map((session) => session.id).sort(), beforeSessions);
});

for (const mode of ["archive", "permanent"]) {
  for (const leader of [false, true]) registerMemberDeleteTest(mode, leader);
  test(`${mode} 发布后事务失败时恢复会话文件、成员和职责快照`, () => checkMemberRollback(mode));
  test(`${mode} 等待期间成员会话被替换时不覆盖新绑定或清空卡片`, (t) => checkMemberRebind(t, mode));
}

function registerMemberDeleteTest(mode, leader) {
  test(`DELETE 成员 ${mode} leader=${leader} 校验预期会话并处理原绑定`, async (t) => {
    const { DELETE } = await jiti.import("../app/api/teams/[id]/members/[memberId]/route.ts");
    const team = await runtime.provisionTeam({ name: `批量-${mode}-${leader}`, cwd: workDir });
    const member = leader ? team.members[0] : await runtime.provisionTeamMember({ teamId: team.id, name: "worker", cwd: workDir });
    const path = await reader.resolveSessionPath(member.sessionId);
    const sessions = (globalThis.__piSessions ??= new Map());
    const fake = makeFakeSession({ sessionId: member.sessionId, cwd: workDir, running: true });
    sessions.set(member.sessionId, fake.wrapper);
    t.after(() => sessions.delete(member.sessionId));
    const request = (suffix) => DELETE(new Request(`http://localhost/?mode=${mode}${suffix}`), {
      params: Promise.resolve({ id: team.id, memberId: member.id }),
    });
    const before = trash.listTrashedSessions().length;
    if (mode === "permanent") {
      assert.equal((await request("")).status, 400);
      await assert.rejects(runtime.archiveTeamMemberSession(team.id, member.id, { mode, allowLeader: true }), /sessionId/);
    }
    for (const stale of ["", "%20", "old-session"]) {
      assert.equal((await request(`&sessionId=${stale}`)).status, 400);
      assert.deepEqual(fake.lifecycle, []);
      assert.equal(existsSync(path), true);
    }
    const response = await request(`&sessionId=${member.sessionId}`);
    const body = await response.json();
    assert.equal(response.status, 200, body.error);
    assert.equal(body.archivedSessionId, member.sessionId);
    assert.equal(body.archived, true);
    assert.deepEqual(fake.lifecycle, ["abort", "shutdown"]);
    assert.equal(existsSync(path), false);
    assert.equal(trash.listTrashedSessions().length, before + Number(mode === "archive"));
    assert.deepEqual(readdirSync(dirname(path)).filter((name) => name.startsWith(".pi-delete-")), []);
    const current = store.getTeam(team.id).members.find((m) => m.id === member.id);
    if (leader) {
      assert.equal(current.sessionId, body.replacementMember.sessionId);
      assert.notEqual(current.sessionId, member.sessionId);
      assert.equal((await request(`&sessionId=${member.sessionId}`)).status, 400);
      assert.equal(existsSync(await reader.resolveSessionPath(current.sessionId)), true);
      assert.deepEqual(store.getTeam(team.id).members[0], current);
    } else assert.equal(current, undefined);
  });
}

async function checkMemberRollback(mode) {
  const team = await runtime.provisionTeam({ name: "归档提交失败", cwd: workDir });
  const member = await runtime.provisionTeamMember({ teamId: team.id, name: "worker-commit", prompt: "原职责", cwd: workDir });
  await store.createTeamCard(team.id, { title: "保留审核人", assignee: member.id, reviewer: member.id }, team.members[0].id);
  const before = store.getTeam(team.id);
  const addon = await jiti.import("./system-prompt-addon.ts");
  const beforeAddon = addon.readSessionSystemPromptAddon(member.sessionId);
  const sessionPath = await reader.resolveSessionPath(member.sessionId);
  const fork = runtime.createTeamMemberSessionFile({ cwd: workDir, displayName: "保留分叉关系", memberName: "fork" });
  const forkLines = readFileSync(fork.sessionFile, "utf8").trimEnd().split("\n");
  forkLines[0] = JSON.stringify({ ...JSON.parse(forkLines[0]), parentSession: sessionPath });
  writeFileSync(fork.sessionFile, forkLines.join("\n") + "\n");
  const beforeTrash = trash.listTrashedSessions().map((item) => item.fileName).sort();
  const { deleteOrArchiveSession } = await jiti.import("./session-delete.ts");
  await assert.rejects(deleteOrArchiveSession(member.sessionId, mode, {
    aroundArchive: async (publishArchive) => {
      await runtime.removeTeamMemberWithCleanup(team.id, member.id, {
        expectedSessionId: member.sessionId,
        beforeCommit() {
          publishArchive();
          assert.equal(existsSync(sessionPath), false, "先确认已经发布归档，再制造提交失败");
          throw new Error("模拟团队提交失败");
        },
      });
    },
  }), /模拟团队提交失败/);
  assert.equal(existsSync(sessionPath), true);
  assert.equal(reader.readSessionHeader(fork.sessionFile).parentSession, sessionPath);
  assert.deepEqual(store.getTeam(team.id), before);
  assert.deepEqual(addon.readSessionSystemPromptAddon(member.sessionId), beforeAddon);
  assert.deepEqual(trash.listTrashedSessions().map((item) => item.fileName).sort(), beforeTrash);
}

async function checkMemberRebind(t, mode) {
  const sessions = (globalThis.__piSessions ??= new Map());
  for (const leaderCase of [false, true]) {
    const team = await runtime.provisionTeam({ name: `归档并发-${leaderCase}`, cwd: workDir });
    const member = leaderCase ? team.members[0]
      : await runtime.provisionTeamMember({ teamId: team.id, name: "concurrent-worker", cwd: workDir });
    const oldPath = await reader.resolveSessionPath(member.sessionId);
    const replacement = runtime.createTeamMemberSessionFile({ cwd: workDir, displayName: "并发替换", memberName: member.name });
    const card = await store.createTeamCard(team.id, { title: "保持原指派", assignee: member.id }, team.members[0].id);
    const fake = makeFakeSession({ sessionId: member.sessionId, cwd: workDir });
    fake.wrapper.shutdown = async () => {
      await store.replaceTeamMemberSession(team.id, member.id, replacement.sessionId);
    };
    sessions.set(member.sessionId, fake.wrapper);
    t.after(() => sessions.delete(member.sessionId));
    await assert.rejects(runtime.archiveTeamMemberSession(team.id, member.id, {
      allowLeader: true, mode, expectedSessionId: member.sessionId,
    }), /成员会话已变化/);
    sessions.delete(member.sessionId);
    const current = store.getTeam(team.id);
    assert.equal(current.members.find((item) => item.id === member.id).sessionId, replacement.sessionId);
    assert.equal(current.cards.find((item) => item.id === card.id).assigneeId, member.id);
    assert.equal(existsSync(oldPath), true);
    assert.equal(existsSync(replacement.sessionFile), true);
  }
}

test("等待归档事务时会话被重新打开，应保留文件和成员状态", async (t) => {
  const team = await runtime.provisionTeam({ name: "归档期间重新打开", cwd: workDir });
  const member = await runtime.provisionTeamMember({ teamId: team.id, name: "reopened-worker", cwd: workDir });
  const before = store.getTeam(team.id);
  const sessionPath = await reader.resolveSessionPath(member.sessionId);
  const sessions = (globalThis.__piSessions ??= new Map());
  t.after(() => sessions.delete(member.sessionId));
  const { deleteOrArchiveSession } = await jiti.import("./session-delete.ts");
  await assert.rejects(deleteOrArchiveSession(member.sessionId, "archive", {
    aroundArchive: async (publishArchive) => {
      await runtime.removeTeamMemberWithCleanup(team.id, member.id, {
        beforeCommit() {
          sessions.set(member.sessionId, makeFakeSession({ sessionId: member.sessionId, cwd: workDir }).wrapper);
          publishArchive();
        },
      });
    },
  }), /会话在归档期间被重新打开/);
  assert.equal(existsSync(sessionPath), true);
  assert.deepEqual(store.getTeam(team.id), before);
});

test("消息链越线只提醒 Leader 审核，不再拦截投递", async (t) => {
  const team = await store.createTeam({
    name: "接力与提醒测试组",
    leader: { sessionId: "s-relay-leader", name: "leader", title: "Leader", cwd: workDir },
  });
  const leader = team.members[0];
  const dev = await store.addTeamMember(team.id, { sessionId: "s-relay-dev", name: "dev", title: "开发", cwd: workDir });
  const reviewer = await store.addTeamMember(team.id, { sessionId: "s-relay-reviewer", name: "reviewer", title: "审核", cwd: workDir });
  const qa = await store.addTeamMember(team.id, { sessionId: "s-relay-qa", name: "qa", title: "测试", cwd: workDir });

  const sessions = (globalThis.__piSessions ??= new Map());
  const fakes = new Map([leader, dev, reviewer, qa].map((member) => {
    const fake = makeFakeSession({ sessionId: member.sessionId, cwd: workDir });
    sessions.set(member.sessionId, fake.wrapper);
    return [member.id, fake];
  }));
  t.after(() => {
    for (const member of [leader, dev, reviewer, qa]) sessions.delete(member.sessionId);
  });
  const noticesToLeader = () => fakes.get(leader.id).sentMessages.filter((item) => item.msg.content.includes("团队消息链提醒"));

  // 1) 正常多角色接力 8 跳照常送达，未到提醒阈值时不打扰 Leader
  const relaySteps = [
    [leader, dev],
    [dev, reviewer],
    [reviewer, dev],
    [dev, reviewer],
    [reviewer, leader],
    [leader, qa],
    [qa, dev],
    [dev, leader],
  ];
  let hop = 0;
  let pairHops = {};
  for (const [from, to] of relaySteps) {
    const res = await runtime.sendTeamMessage({
      team: latestTeam(),
      from,
      toNameOrId: to.name,
      message: `${from.name} -> ${to.name}`,
      currentHop: hop,
      currentPairHops: pairHops,
    });
    hop = res.hop;
    pairHops = res.pairHops;
  }
  assert.equal(hop, 8);
  assert.ok([...fakes.values()].every((fake) => fake.sentMessages.length > 0));
  assert.equal(noticesToLeader().length, 0, "8 跳在提醒阈值以内");

  // 2) 同一对成员（dev <-> reviewer）从空账本开始往返到 6 次：第 6 条照常送达，并提醒 Leader 一次
  let pingHop = 0;
  let pingPairHops = {};
  const reviewerBefore = fakes.get(reviewer.id).sentMessages.length;
  for (let i = 0; i < runtime.TEAM_RELAY_PAIR_NOTICE; i += 1) {
    const [from, to] = i % 2 === 0 ? [dev, reviewer] : [reviewer, dev];
    const res = await runtime.sendTeamMessage({
      team: latestTeam(),
      from,
      toNameOrId: to.name,
      message: `ping ${i + 1}`,
      currentHop: pingHop,
      currentPairHops: pingPairHops,
    });
    pingHop = res.hop;
    pingPairHops = res.pairHops;
  }
  const reviewerDeliveries = fakes.get(reviewer.id).sentMessages.length - reviewerBefore;
  assert.equal(reviewerDeliveries, 3, "6 次往返全部送达，没有任何一条被拦截");
  assert.equal(pingPairHops[runtime.teamPairKey(dev.id, reviewer.id)], runtime.TEAM_RELAY_PAIR_NOTICE);
  assert.equal(noticesToLeader().length, 1);
  assert.match(noticesToLeader()[0].msg.content, /已往返 \d+ 次/);

  // 3) 第 7 次往返照常送达，阈值只在 1、2、4… 倍处提醒，不重复打扰
  const seventhPing = await runtime.sendTeamMessage({
    team: latestTeam(),
    from: dev,
    toNameOrId: reviewer.name,
    message: "ping 7",
    currentHop: pingHop,
    currentPairHops: pingPairHops,
  });
  assert.equal(seventhPing.relayNotice, undefined);
  assert.equal(noticesToLeader().length, 1);

  // 4) 总跳数达到 24 跳：消息照常送达，同时提醒 Leader；48 跳再提醒一次，25/36 跳不提醒
  const qaBefore = fakes.get(qa.id).sentMessages.length;
  const hitTotal = await runtime.sendTeamMessage({
    team: latestTeam(),
    from: dev,
    toNameOrId: qa.name,
    message: "第 24 跳",
    currentHop: runtime.TEAM_RELAY_HOP_NOTICE - 1,
    currentPairHops: {},
  });
  assert.equal(hitTotal.hop, runtime.TEAM_RELAY_HOP_NOTICE);
  assert.equal(hitTotal.relayNotice?.notified, true);
  assert.equal(fakes.get(qa.id).sentMessages.length, qaBefore + 1, "越线消息本身仍然送达");
  assert.match(fakes.get(qa.id).sentMessages.at(-1).msg.content, /第 24 跳/);

  const overLimit = await runtime.sendTeamMessage({
    team: latestTeam(),
    from: dev,
    toNameOrId: qa.name,
    message: "第 25 跳",
    currentHop: runtime.TEAM_RELAY_HOP_NOTICE,
    currentPairHops: {},
  });
  assert.equal(overLimit.relayNotice, undefined);

  // 36 跳（1.5 倍阈值）不在 1、2、4 倍上，不重复提醒
  const notYetDoubled = await runtime.sendTeamMessage({
    team: latestTeam(),
    from: dev,
    toNameOrId: qa.name,
    message: "第 36 跳",
    currentHop: 35,
    currentPairHops: {},
  });
  assert.equal(notYetDoubled.relayNotice, undefined);

  const doubled = await runtime.sendTeamMessage({
    team: latestTeam(),
    from: dev,
    toNameOrId: qa.name,
    message: "第 48 跳",
    currentHop: runtime.TEAM_RELAY_HOP_NOTICE * 2 - 1,
    currentPairHops: {},
  });
  assert.equal(doubled.relayNotice?.notified, true);

  // 5) Leader 自己是发起方时不再自报：工具返回里看得到跳数即可
  const noticesBefore = noticesToLeader().length;
  const leaderSend = await runtime.sendTeamMessage({
    team: latestTeam(),
    from: leader,
    toNameOrId: qa.name,
    message: "Leader 自己发的",
    currentHop: runtime.TEAM_RELAY_HOP_NOTICE - 1,
    currentPairHops: {},
  });
  assert.equal(leaderSend.hop, runtime.TEAM_RELAY_HOP_NOTICE);
  assert.equal(leaderSend.relayNotice?.notified, false);
  assert.equal(noticesToLeader().length, noticesBefore);

  // 6) 发送频率也不再限制：1 分钟内对同一成员连续 12 条全部送达
  const qaBurstBefore = fakes.get(qa.id).sentMessages.length;
  for (let i = 0; i < 12; i += 1) {
    const res = await runtime.sendTeamMessage({
      team: latestTeam(),
      from: dev,
      toNameOrId: qa.name,
      message: `burst ${i + 1}`,
      currentHop: 0,
      currentPairHops: {},
    });
    assert.equal(res.to.id, qa.id);
  }
  assert.equal(fakes.get(qa.id).sentMessages.length, qaBurstBefore + 12, "连续 12 条不再被频率限制拦下");

  function latestTeam() {
    return store.getTeam(team.id);
  }
});

/** 只处理 compact / abort 的成员实例：默认模型与档位也照常暴露，方便换会话时继承配置。 */
function makeContextSession({ sessionId, cwd, running = false, compactResult, compactError }) {
  const commands = [];
  const lifecycle = [];
  let isRunning = running;
  let alive = true;
  const wrapper = {
    sessionId,
    cwd,
    isAlive: () => alive,
    diskFreshness: () => "current",
    waitUntilReady: async () => undefined,
    isRunning: () => isRunning,
    setRunning: (value) => {
      isRunning = value;
    },
    shutdown: async () => {
      lifecycle.push("shutdown");
      alive = false;
    },
    send: async (cmd) => {
      commands.push(cmd);
      if (cmd.type === "abort") {
        lifecycle.push("abort");
        isRunning = false;
        return null;
      }
      if (cmd.type === "compact") {
        if (compactError) throw new Error(compactError);
        return compactResult ?? null;
      }
      return null;
    },
    inner: {
      model: { provider: "openai", id: "gpt-4.1" },
      agent: { state: { thinkingLevel: "high" } },
    },
  };
  return { wrapper, commands, lifecycle };
}

test("team_member_compact 压缩成员上下文，拒绝 Leader 与运行中的成员", async (t) => {
  const team = await runtime.provisionTeam({ name: "压缩测试组", cwd: workDir });
  const leader = team.members[0];
  const dev = await runtime.provisionTeamMember({ teamId: team.id, name: "dev-compact", title: "开发", cwd: workDir });

  const sessions = (globalThis.__piSessions ??= new Map());
  const fake = makeContextSession({
    sessionId: dev.sessionId,
    cwd: workDir,
    compactResult: { tokensBefore: 128_400, estimatedTokensAfter: 9_800 },
  });
  sessions.set(dev.sessionId, fake.wrapper);
  t.after(() => sessions.delete(dev.sessionId));

  // Leader 就是调用方，压缩自己会把这一轮 abort 掉
  await assert.rejects(runtime.compactTeamMemberSession(team.id, leader.id), /leader 不能压缩自己/);

  const result = await runtime.compactTeamMemberSession(team.id, dev.id, { customInstructions: "只保留结论" });
  assert.deepEqual(fake.commands.map((cmd) => cmd.type), ["compact"]);
  assert.equal(fake.commands[0].customInstructions, "只保留结论");
  assert.equal(result.tokensBefore, 128_400);
  assert.equal(result.estimatedTokensAfter, 9_800);

  // 运行中的成员会被拒绝：SDK 的 compact() 一进来就 abort 当前回合
  fake.wrapper.setRunning(true);
  await assert.rejects(runtime.compactTeamMemberSession(team.id, dev.id), /正在运行/);

  assert.equal(ext.TEAM_LEADER_TOOL_NAMES.includes("team_member_compact"), true);
  assert.match(ext.buildTeamPromptSection(store.getTeam(team.id), leader), /team_member_compact/);
});

test("team_member_compact 把「历史太短」如实回报，不当成失败", async (t) => {
  const team = await runtime.provisionTeam({ name: "空压缩组", cwd: workDir });
  const dev = await runtime.provisionTeamMember({ teamId: team.id, name: "dev-small", cwd: workDir });

  const sessions = (globalThis.__piSessions ??= new Map());
  const fake = makeContextSession({
    sessionId: dev.sessionId,
    cwd: workDir,
    compactError: "Nothing to compact (session too small)",
  });
  sessions.set(dev.sessionId, fake.wrapper);
  t.after(() => sessions.delete(dev.sessionId));

  const result = await runtime.compactTeamMemberSession(team.id, dev.id);
  assert.equal(result.member.id, dev.id);
  assert.equal(result.tokensBefore, undefined);
  assert.equal(result.estimatedTokensAfter, undefined);
});

test("team_member_clear_context 换新会话，旧会话移入回收站", async (t) => {
  const team = await runtime.provisionTeam({ name: "清空测试组", cwd: workDir });
  const leader = team.members[0];
  const dev = await runtime.provisionTeamMember({
    teamId: team.id,
    name: "dev-clear",
    title: "开发",
    prompt: "你负责后端接口",
    cwd: workDir,
  });
  const card = await store.createTeamCard(team.id, { title: "保留成员指派", assignee: dev.id, reviewer: dev.id }, leader.id);
  const oldPath = await reader.resolveSessionPath(dev.sessionId);
  assert.ok(oldPath && existsSync(oldPath));
  const oldTextBefore = readFileSync(oldPath, "utf8");

  const sessions = (globalThis.__piSessions ??= new Map());
  const fake = makeContextSession({ sessionId: dev.sessionId, cwd: workDir });
  sessions.set(dev.sessionId, fake.wrapper);
  t.after(() => sessions.delete(dev.sessionId));

  await assert.rejects(runtime.clearTeamMemberSession(team.id, leader.id), /leader 不能清空自己的上下文/);

  // 运行中的成员先拒绝：换会话会丢掉只在内存里的排队消息
  fake.wrapper.setRunning(true);
  await assert.rejects(runtime.clearTeamMemberSession(team.id, dev.id), /正在运行/);
  fake.wrapper.setRunning(false);

  // 暂停中的成员清空后仍是暂停状态，别顺手把它叫醒
  await runtime.pauseTeamMember(team.id, dev.id, { reason: "换上下文" });

  const result = await runtime.clearTeamMemberSession(team.id, dev.id);
  assert.notEqual(result.member.sessionId, dev.sessionId);
  assert.equal(result.previousMember.sessionId, dev.sessionId);
  assert.deepEqual(fake.lifecycle, ["shutdown"], "旧实例换下前先关掉");

  const reloaded = store.getTeam(team.id).members.find((member) => member.id === dev.id);
  assert.equal(reloaded.sessionId, result.member.sessionId);
  assert.equal(reloaded.name, "dev-clear");
  assert.equal(reloaded.title, "开发");
  assert.equal(reloaded.prompt, "你负责后端接口");
  assert.equal(reloaded.paused, true, "暂停状态跟着成员走");
  assert.equal("lastActivity" in reloaded, false, "新会话没有活动记录");
  const keptCard = store.getTeam(team.id).cards.find((item) => item.id === card.id);
  assert.equal(keptCard.assigneeId, dev.id);
  assert.equal(keptCard.reviewerId, dev.id);

  assert.equal(existsSync(oldPath), false, "旧会话从普通会话目录移除");
  const archived = trash.listTrashedSessions().find((item) => item.sessionId === dev.sessionId);
  assert.ok(archived, "旧会话进入回收站");
  assert.equal(readFileSync(archived.trashPath, "utf8"), oldTextBefore, "归档保留完整历史");
  assert.equal((await reader.listAllSessions({ force: true })).some((item) => item.id === dev.sessionId), false, "普通会话列表不再出现旧会话");

  const newPath = await reader.resolveSessionPath(result.member.sessionId);
  assert.ok(newPath && existsSync(newPath));
  const newText = readFileSync(newPath, "utf8");
  assert.match(newText, /dev-clear/, "新会话带上成员标识");
  assert.equal(newText.includes('"type":"message"'), false, "新会话没有历史消息");

  // 新会话保留团队职责，旧会话解除托管，恢复时不会继续带着团队职责。
  const newAddon = addon.readSessionSystemPromptAddonRecord(result.member.sessionId);
  assert.equal(newAddon?.teamManaged, true);
  assert.equal(newAddon?.text, "你负责后端接口");
  assert.equal(addon.readSessionSystemPromptAddonRecord(dev.sessionId), null);

  assert.equal(ext.TEAM_LEADER_TOOL_NAMES.includes("team_member_clear_context"), true);
  assert.match(ext.buildTeamPromptSection(store.getTeam(team.id), leader), /team_member_clear_context/);
});

test("清空上下文归档失败时保留旧绑定和职责，不遗留新会话，重试可成功", async (t) => {
  const team = await runtime.provisionTeam({ name: "清空归档失败组", cwd: workDir });
  const member = await runtime.provisionTeamMember({ teamId: team.id, name: "clear-failure", prompt: "保留原职责", cwd: workDir });
  const oldPath = await reader.resolveSessionPath(member.sessionId);
  const beforeTeam = store.getTeam(team.id);
  const beforeAddon = addon.readSessionSystemPromptAddonRecord(member.sessionId);
  const beforeSessions = (await reader.listAllSessions({ force: true })).map((item) => item.id).sort();
  const beforeTrash = trash.listTrashedSessions().map((item) => item.fileName).sort();
  const sessions = (globalThis.__piSessions ??= new Map());
  const fake = makeContextSession({ sessionId: member.sessionId, cwd: workDir });
  const shutdown = fake.wrapper.shutdown;
  fake.wrapper.shutdown = async () => { throw new Error("模拟归档前关闭失败"); };
  sessions.set(member.sessionId, fake.wrapper);
  t.after(() => sessions.delete(member.sessionId));

  await assert.rejects(runtime.clearTeamMemberSession(team.id, member.id), /模拟归档前关闭失败/);
  assert.deepEqual(store.getTeam(team.id), beforeTeam);
  assert.deepEqual(addon.readSessionSystemPromptAddonRecord(member.sessionId), beforeAddon);
  assert.equal(existsSync(oldPath), true);
  assert.deepEqual((await reader.listAllSessions({ force: true })).map((item) => item.id).sort(), beforeSessions);
  assert.deepEqual(trash.listTrashedSessions().map((item) => item.fileName).sort(), beforeTrash);

  fake.wrapper.shutdown = shutdown;
  const result = await runtime.clearTeamMemberSession(team.id, member.id);
  assert.notEqual(result.member.sessionId, member.sessionId);
  assert.equal(existsSync(oldPath), false);
  assert.ok(trash.listTrashedSessions().some((item) => item.sessionId === member.sessionId));
});

test("清空上下文时成员会话在关闭期间被替换：放弃提交并清理预建的新会话", async (t) => {
  const { readdirSync } = await import("node:fs");
  const team = await runtime.provisionTeam({ name: "清空并发组", cwd: workDir });
  const member = await runtime.provisionTeamMember({ teamId: team.id, name: "clear-race", cwd: workDir });
  const replacement = runtime.createTeamMemberSessionFile({ cwd: workDir, displayName: "并发替换", memberName: member.name });

  const sessions = (globalThis.__piSessions ??= new Map());
  const fake = makeContextSession({ sessionId: member.sessionId, cwd: workDir });
  fake.wrapper.shutdown = async () => {
    await store.replaceTeamMemberSession(team.id, member.id, replacement.sessionId);
  };
  sessions.set(member.sessionId, fake.wrapper);
  t.after(() => sessions.delete(member.sessionId));

  const sessionsBefore = (await reader.listAllSessions()).length;
  const addonDir = join(agentDir, "pi-web-system-prompt-addon-sessions");
  const addonFilesBefore = existsSync(addonDir) ? readdirSync(addonDir).length : 0;

  const oldPath = await reader.resolveSessionPath(member.sessionId);
  const trashBefore = trash.listTrashedSessions().map((item) => item.fileName).sort();
  await assert.rejects(runtime.clearTeamMemberSession(team.id, member.id), /成员会话已变化/);

  const current = store.getTeam(team.id).members.find((item) => item.id === member.id);
  assert.equal(current.sessionId, replacement.sessionId, "并发换上的绑定不能被覆盖");
  assert.equal(existsSync(oldPath), true, "换绑失败时不能归档旧会话");
  assert.deepEqual(trash.listTrashedSessions().map((item) => item.fileName).sort(), trashBefore);
  assert.equal(existsSync(replacement.sessionFile), true);
  assert.equal((await reader.listAllSessions()).length, sessionsBefore, "预建的新会话文件要回收");
  const addonFilesAfter = existsSync(addonDir) ? readdirSync(addonDir).length : 0;
  assert.equal(addonFilesAfter, addonFilesBefore, "预建的职责快照要回收");
});

test("投递等待期间成员上下文被清空：拒绝写进旧会话并回报发送方", async (t) => {
  const team = await runtime.provisionTeam({ name: "清空投递组", cwd: workDir });
  const leader = team.members[0];
  const dev = await runtime.provisionTeamMember({ teamId: team.id, name: "dev-wake", cwd: workDir });

  let releaseInit;
  const initBarrier = new Promise((resolve) => {
    releaseInit = resolve;
  });
  const sessions = (globalThis.__piSessions ??= new Map());
  const fake = makeContextSession({ sessionId: dev.sessionId, cwd: workDir });
  fake.wrapper.waitUntilReady = async () => {
    await initBarrier;
  };
  let delivered = 0;
  fake.wrapper.inner.sendCustomMessage = async () => {
    delivered += 1;
  };
  sessions.set(dev.sessionId, fake.wrapper);
  t.after(() => sessions.delete(dev.sessionId));

  const sendPromise = runtime.sendTeamMessage({
    team: store.getTeam(team.id),
    from: leader,
    toNameOrId: dev.name,
    message: "开始干活",
  });
  // 等待初始化期间 Leader 清空了这个成员的上下文：消息是按旧会话 ID 捕获的，不能再投递。
  const replacement = runtime.createTeamMemberSessionFile({ cwd: workDir, displayName: "换会话", memberName: dev.name });
  await store.replaceTeamMemberSession(team.id, dev.id, replacement.sessionId);
  releaseInit();

  await assert.rejects(sendPromise, /上下文已被清空/);
  assert.equal(delivered, 0, "旧会话一条消息都不该收到");
});
