import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const {
  MAX_RECOVERY_AGE_MS,
  claimInterruptedRuns,
  claimInterruptedRun,
  currentInterruptedRun,
  forgetSessionRun,
  getInterruptedRunsPath,
  markSessionRunSettled,
  markSessionRunStarted,
  noteSessionStopped,
  readInterruptedRuns,
  recoverInterruptedSessionRuns,
  resetInterruptedRunsForTests,
  restartRecoveryMessage,
  sessionStopCount,
  snapshotInterruptedRuns,
} = await jiti.import("./restart-recovery.ts");
const {
  getRestartRecoverySettingsPath,
  isRestartRecoveryEnabled,
  writeRestartRecoveryEnabled,
} = await jiti.import("./restart-recovery-settings.ts");

/** 每个用例用独立的 agent 目录，避免污染真实数据。 */
function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-web-restart-recovery-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
  const cwd = join(root, "project");
  mkdirSync(cwd, { recursive: true });
  t.after(() => {
    resetInterruptedRunsForTests();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  });
  const sessionFile = (id) => {
    const file = join(process.env.PI_CODING_AGENT_DIR, "sessions", `${id}.jsonl`);
    mkdirSync(join(process.env.PI_CODING_AGENT_DIR, "sessions"), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id, cwd })}\n`);
    return file;
  };
  return { root, cwd, sessionFile };
}


const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

/** 等调度推进到指定阶段，不靠固定延时猜并发顺序。 */
async function waitUntil(predicate) {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "恢复调度没有在期限内推进到预期阶段");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/** 只够跑通 Stop 路径的最小假会话。 */
function makeStopInner({ id = "stopped", cwd, sessionFile, subscribe, abort }) {
  const model = { provider: "test-provider", id: "test-model", api: "openai-completions" };
  return {
    sessionId: id,
    sessionFile,
    isStreaming: true,
    isCompacting: false,
    isBashRunning: false,
    autoCompactionEnabled: true,
    autoRetryEnabled: true,
    model,
    modelRuntime: { getModel: () => model, refresh: async () => {} },
    sessionManager: {
      getCwd: () => cwd,
      getEntries: () => [],
      getSessionFile: () => sessionFile,
      appendCustomEntry: () => "entry-1",
      getEntry: () => undefined,
    },
    settingsManager: { setProjectTrusted: () => {} },
    agent: { state: {}, steeringQueue: { messages: [] }, followUpQueue: { messages: [] } },
    extensionRunner: {
      getRegisteredCommands: () => [],
      setUIContext: () => {},
      emit: async () => {},
    },
    promptTemplates: [],
    resourceLoader: { getSkills: () => ({ skills: [] }) },
    getActiveToolNames: () => [],
    getAllTools: () => [],
    setActiveToolsByName() {},
    subscribe,
    getContextUsage: () => null,
    getSteeringMessages: () => [],
    getFollowUpMessages: () => [],
    pendingMessageCount: 0,
    clearQueue: () => ({ steering: [], followUp: [] }),
    abort,
    dispose: () => {},
    reload: async (options) => { await options?.beforeSessionStart?.(); },
  };
}

test("轮次开始登记、结束清除，记录落在 agent 目录", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  const file = sessionFile("s1");
  markSessionRunStarted({ sessionId: "s1", cwd, sessionFile: file });
  assert.deepEqual(readInterruptedRuns().map((run) => run.sessionId), ["s1"]);
  assert.equal(existsSync(getInterruptedRunsPath()), true);
  assert.equal(JSON.parse(readFileSync(getInterruptedRunsPath(), "utf8")).version, 1);

  // 同一轮重复开始只更新字段，不重复登记
  markSessionRunStarted({ sessionId: "s1", cwd, sessionFile: file });
  assert.equal(readInterruptedRuns().length, 1);

  markSessionRunSettled("s1");
  assert.deepEqual(readInterruptedRuns(), []);
});

test("认领只会发生一次：崩溃后再重启不会重复唤醒", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  markSessionRunStarted({ sessionId: "s1", cwd, sessionFile: sessionFile("s1") });
  markSessionRunStarted({ sessionId: "s2", cwd, sessionFile: sessionFile("s2") });

  const first = claimInterruptedRuns();
  assert.deepEqual(first.map((run) => run.sessionId), ["s1", "s2"]);
  // 认领后即使进程再崩一次，也不会再读到这两条
  resetInterruptedRunsForTests();
  assert.deepEqual(claimInterruptedRuns(), []);
});

test("初始化期间只读核对；按原轮次清理时不会删掉用户新开的轮次", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  markSessionRunStarted({ sessionId: "a", cwd, sessionFile: sessionFile("a") });
  const [old] = readInterruptedRuns();
  assert.deepEqual(currentInterruptedRun(old), old, "初始化期间不消费标记");
  await new Promise((resolve) => setTimeout(resolve, 2));
  markSessionRunStarted({ sessionId: "a", cwd, sessionFile: sessionFile("a") });
  const [next] = readInterruptedRuns();
  assert.equal(currentInterruptedRun(old), null, "身份变了就不再是同一轮");
  assert.equal(claimInterruptedRun(old), null, "旧轮次的清理不能误删新轮次");
  assert.deepEqual(readInterruptedRuns(), [next]);
  assert.deepEqual(claimInterruptedRun(next), next);
  assert.deepEqual(readInterruptedRuns(), []);
});

test("认领会丢弃过期、目录消失与会话文件消失的记录", async (t) => {
  const { cwd, sessionFile, root } = scratch(t);
  const gone = sessionFile("gone");
  rmSync(gone);
  markSessionRunStarted({ sessionId: "stale", cwd, sessionFile: sessionFile("stale") });
  markSessionRunStarted({ sessionId: "gone", cwd, sessionFile: gone });
  markSessionRunStarted({ sessionId: "live", cwd, sessionFile: sessionFile("live") });
  // 手工把 stale 的启动时间改到 25 小时前
  const storePath = getInterruptedRunsPath();
  const stored = JSON.parse(readFileSync(storePath, "utf8"));
  stored.runs.stale.startedAt = new Date(Date.now() - MAX_RECOVERY_AGE_MS - 60_000).toISOString();
  writeFileSync(storePath, JSON.stringify(stored));
  resetInterruptedRunsForTests();

  const claimed = claimInterruptedRuns({ storePath });
  assert.deepEqual(claimed.map((run) => run.sessionId), ["live"]);
  assert.equal(root.length > 0, true);
});

test("未实际投递的失败重试一次，仍失败时保留记录", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  markSessionRunStarted({ sessionId: "s1", cwd, sessionFile: sessionFile("s1") });
  markSessionRunStarted({ sessionId: "s2", cwd, sessionFile: sessionFile("s2") });
  markSessionRunStarted({ sessionId: "s3", cwd, sessionFile: sessionFile("s3") });
  const s2Before = readInterruptedRuns().find((run) => run.sessionId === "s2");

  const woken = [];
  const result = await recoverInterruptedSessionRuns({
    enabled: true,
    gapMs: 0,
    wake: async (input) => {
      woken.push(input.sessionId);
      if (input.sessionId === "s2") throw new Error("初始化失败");
    },
  });
  assert.deepEqual(woken, ["s1", "s2", "s2", "s3"], "s2 没投递出去，允许一次有界重试");
  assert.deepEqual(result, { recovered: 2, failed: 1, skipped: 0 });
  const after = readInterruptedRuns();
  assert.deepEqual(after.map((run) => run.sessionId), ["s2"]);
  assert.equal(after[0].startedAt, s2Before.startedAt, "没投递的失败保留原轮次身份");

  // 下次恢复仍能继续处理这条记录
  const retried = [];
  const second = await recoverInterruptedSessionRuns({
    enabled: true,
    gapMs: 0,
    wake: async (input) => { retried.push(input.sessionId); },
  });
  assert.deepEqual(retried, ["s2"]);
  assert.equal(second.recovered, 1);
  assert.deepEqual(readInterruptedRuns(), []);
});

test("初始化等待期间不消费标记，两秒到期也不当成功", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  markSessionRunStarted({ sessionId: "slow", cwd, sessionFile: sessionFile("slow") });
  const before = readInterruptedRuns()[0];
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const recovery = recoverInterruptedSessionRuns({
    enabled: true,
    gapMs: 0,
    wake: async (input) => {
      entered.resolve();
      await release.promise;
      input.beforeDeliver?.();
      // 模拟 wakeSession 两秒到期：消息发出去了，但还没看到真实 agent_start。
      input.onUnconfirmed?.();
    },
  });
  await entered.promise;
  // 初始化还没完成时，磁盘上的标记必须还在；此时进程再退出也能下次恢复。
  assert.deepEqual(readInterruptedRuns(), [before]);
  release.resolve();
  const result = await recovery;
  assert.deepEqual(result, { recovered: 0, failed: 0, skipped: 0, pending: 1 });
  assert.deepEqual(readInterruptedRuns(), [before], "没有 agent_start 就不能清标记");

  // 同进程已经尝试过，不能把不确定是否提交过的请求再发一遍
  const duplicate = [];
  const again = await recoverInterruptedSessionRuns({
    enabled: true,
    gapMs: 0,
    wake: async (input) => { duplicate.push(input.sessionId); },
  });
  assert.deepEqual(duplicate, []);
  assert.equal(again.skipped, 1);
  assert.deepEqual(readInterruptedRuns(), [before]);
});

test("调用 sendCustomMessage 后失败不重试，记录留到下次进程启动", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  markSessionRunStarted({ sessionId: "uncertain", cwd, sessionFile: sessionFile("uncertain") });
  const before = readInterruptedRuns()[0];
  const woken = [];
  const result = await recoverInterruptedSessionRuns({
    enabled: true,
    gapMs: 0,
    wake: async (input) => {
      woken.push(input.sessionId);
      input.beforeDeliver?.();
      throw new Error("投递后连接断开");
    },
  });
  assert.deepEqual(woken, ["uncertain"], "可能已提交，不能盲重发");
  assert.deepEqual(result, { recovered: 0, failed: 1, skipped: 0 });
  assert.deepEqual(readInterruptedRuns(), [before]);

  const duplicate = [];
  const again = await recoverInterruptedSessionRuns({
    enabled: true,
    gapMs: 0,
    wake: async (input) => { duplicate.push(input.sessionId); },
  });
  assert.deepEqual(duplicate, []);
  assert.equal(again.skipped, 1);
  assert.deepEqual(readInterruptedRuns(), [before]);

  // 模拟进程重启：不确定状态只活在本进程，新进程仍会尝试恢复这条记录
  resetInterruptedRunsForTests();
  const recovered = [];
  const restarted = await recoverInterruptedSessionRuns({
    enabled: true,
    gapMs: 0,
    wake: async (input) => { recovered.push(input.sessionId); },
  });
  assert.deepEqual(recovered, ["uncertain"]);
  assert.equal(restarted.recovered, 1);
  assert.deepEqual(readInterruptedRuns(), []);
});

test("同一会话并发恢复只投递一次", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  markSessionRunStarted({ sessionId: "once", cwd, sessionFile: sessionFile("once") });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let wakeCount = 0;
  const first = recoverInterruptedSessionRuns({
    enabled: true,
    gapMs: 0,
    wake: async () => {
      wakeCount += 1;
      entered.resolve();
      await release.promise;
    },
  });
  await entered.promise;
  const second = await recoverInterruptedSessionRuns({
    enabled: true,
    gapMs: 0,
    wake: async () => { wakeCount += 1; },
  });
  assert.equal(wakeCount, 1, "恢复租约挡住第二个入口");
  assert.equal(second.skipped, 1);
  release.resolve();
  await first;
  assert.deepEqual(readInterruptedRuns(), []);
});


test("用户按下 Stop 就清掉恢复标记，不等 abort 结算", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  const file = sessionFile("stopped");
  const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
  const listeners = [];
  let releaseAbort;
  const inner = makeStopInner({
    cwd,
    sessionFile: file,
    subscribe: (listener) => { listeners.push(listener); return () => {}; },
    // 工具不响应中止：abort 一直挂着，永远等不到 agent_settled
    abort: () => new Promise((resolve) => { releaseAbort = resolve; }),
  });
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  wrapper.start();
  const emit = (event) => { for (const listener of listeners) listener(event); };

  emit({ type: "agent_start" });
  assert.deepEqual(readInterruptedRuns().map((run) => run.sessionId), ["stopped"]);
  assert.equal(sessionStopCount("stopped"), 0);

  const stopping = wrapper.send({ type: "abort" });
  await nextTurn();
  await nextTurn();
  assert.deepEqual(readInterruptedRuns(), [], "Stop 一接受就该清标记，不能等 agent_settled");
  assert.equal(sessionStopCount("stopped"), 1, "还要推进 Stop 代次，让在途的恢复消息作废");

  // 迟到的同一轮事件不能把标记写回去
  emit({ type: "agent_start" });
  assert.deepEqual(readInterruptedRuns(), []);

  releaseAbort();
  await stopping;
  assert.deepEqual(readInterruptedRuns(), []);
});


test("登记总是换新的轮次身份（重启后的一轮不等于上一进程的那一轮）", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  const file = sessionFile("a");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  markSessionRunStarted({ sessionId: "a", cwd, sessionFile: file });
  const first = readInterruptedRuns()[0].startedAt;
  markSessionRunStarted({ sessionId: "a", cwd, sessionFile: file });
  assert.notEqual(readInterruptedRuns()[0].startedAt, first);
});

test("等待名额时用户手动启动候选：不重复唤醒且保留新轮次记录", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  for (const id of ["a", "c", "d", "e", "b"]) {
    markSessionRunStarted({ sessionId: id, cwd, sessionFile: sessionFile(id) });
  }
  const bBefore = readInterruptedRuns().find((run) => run.sessionId === "b");
  let running = null;
  const woken = [];
  await recoverInterruptedSessionRuns({
    enabled: true,
    gapMs: 0,
    turnPollMs: 1,
    wake: async (input) => {
      woken.push(input.sessionId);
      if (input.sessionId === "a") running = "a";
    },
    getSession: (id) => ({
      isAlive: () => true,
      isRunning: () => running === id,
      isAwaitingInput: () => false,
    }),
    sleep: async () => {
      if (running !== "a") return;
      // a 结束之前，用户先手动启动仍在等待名额的第五个候选 b。
      running = "b";
      await new Promise((resolve) => setTimeout(resolve, 2));
      markSessionRunStarted({ sessionId: "b", cwd, sessionFile: sessionFile("b") });
    },
  });
  assert.deepEqual(woken, ["a", "c", "d", "e"], "b 已经在跑，不能再唤醒一遍");
  const after = readInterruptedRuns();
  assert.deepEqual(after.map((run) => run.sessionId), ["b"], "b 的记录必须留着");
  assert.notEqual(after[0].startedAt, bBefore.startedAt, "手动启动换成了新的轮次身份");
});

test("手动压缩里按 Stop，不会挡住之后正常提问的标记", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  const file = sessionFile("compacted");
  const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
  const listeners = [];
  // 空闲时手动压缩：只有 isCompacting，没有 agent 回合；中止还得不到响应
  const inner = makeStopInner({
    id: "compacted",
    cwd,
    sessionFile: file,
    subscribe: (listener) => { listeners.push(listener); return () => {}; },
    abort: () => new Promise(() => {}),
  });
  inner.isStreaming = false;
  inner.isCompacting = true;
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  wrapper.start();

  void wrapper.send({ type: "abort" });
  await nextTurn();
  assert.deepEqual(readInterruptedRuns(), [], "Stop 清掉标记");

  // 压缩结束（只有 compaction_end，没有 agent_settled），用户随后正常提问
  inner.isCompacting = false;
  for (const listener of listeners) listener({ type: "agent_start" });
  assert.deepEqual(
    readInterruptedRuns().map((run) => run.sessionId),
    ["compacted"],
    "没有 agent 回合的 Stop 不该抑制之后的登记",
  );
});


test("候选会话已经在运行时不消费它的记录（跳过不等于放弃恢复）", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  markSessionRunStarted({ sessionId: "b", cwd, sessionFile: sessionFile("b") });
  const before = readInterruptedRuns()[0];
  const result = await recoverInterruptedSessionRuns({
    enabled: true,
    gapMs: 0,
    wake: async () => { throw new Error("已经在跑，不该再唤醒"); },
    // 会话已经在跑（比如用户启动时就打开着），记录还是原样
    getSession: () => ({ isAlive: () => true, isRunning: () => true, isAwaitingInput: () => false }),
  });
  assert.equal(result.skipped, 1);
  const after = readInterruptedRuns();
  assert.deepEqual(after.map((run) => run.sessionId), ["b"]);
  assert.equal(after[0].startedAt, before.startedAt);
});


test("认领后、投递前用户启动了会话：不投递，新轮次的标记保留", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 1));
  let running = null;
  const delivered = [];
  const options = (wake) => ({
    enabled: true,
    gapMs: 0,
    turnPollMs: 1,
    // 有 bug 时这里会一直等下去，给个短期限让用例快速失败而不是挂住
    turnWaitTimeoutMs: 20,
    wake,
    getSession: (id) => ({
      isAlive: () => true,
      isRunning: () => running === id,
      isAwaitingInput: () => false,
    }),
    sleep: tick,
  });

  // 第一次：没人抢先，正常投递
  markSessionRunStarted({ sessionId: "a", cwd, sessionFile: sessionFile("a") });
  const first = await recoverInterruptedSessionRuns(options(async (input) => {
    input.beforeDeliver?.();
    delivered.push(input.sessionId);
  }));
  assert.deepEqual(delivered, ["a"]);
  assert.equal(first.recovered, 1);
  assert.equal(first.skipped, 0, "认领前它还没在跑");

  // 第二次：认领之后、投递之前，用户自己启动了这个会话
  markSessionRunStarted({ sessionId: "a", cwd, sessionFile: sessionFile("a") });
  const second = await recoverInterruptedSessionRuns(options(async (input) => {
    running = input.sessionId;
    // 用户这一轮也登记了记录（身份已换新）
    markSessionRunStarted({ sessionId: "a", cwd, sessionFile: sessionFile("a") });
    input.beforeDeliver?.();
    delivered.push(input.sessionId);
  }));
  assert.deepEqual(delivered, ["a"], "第二次不该投递");
  assert.equal(second.skipped, 1, "被用户抢先算跳过");
  assert.equal(second.failed, 0, "不是失败");
  assert.deepEqual(readInterruptedRuns().map((run) => run.sessionId), ["a"], "用户这一轮的标记必须留着");
});


test("认领后初始化期间用户按 Stop：初始化完成也不投递", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  markSessionRunStarted({ sessionId: "a", cwd, sessionFile: sessionFile("a") });

  const delivered = [];
  const result = await recoverInterruptedSessionRuns({
    enabled: true,
    gapMs: 0,
    turnPollMs: 1,
    turnWaitTimeoutMs: 20,
    wake: async (input) => {
      // 模拟 wakeSession 打开会话、等扩展初始化的这段时间里用户按了 Stop：
      // 即便此时只更新了 Stop 代次，投递前也要取消恢复。
      noteSessionStopped(input.sessionId);
      input.beforeDeliver?.();
      delivered.push(input.sessionId);
    },
    getSession: () => ({ isAlive: () => true, isRunning: () => false, isAwaitingInput: () => false }),
    sleep: () => Promise.resolve(),
  });
  assert.deepEqual(delivered, [], "用户刚取消过，不能再投递");
  assert.equal(result.skipped, 1);
  assert.equal(result.failed, 0);
  assert.deepEqual(readInterruptedRuns(), [], "不再重新登记标记");
});

test("唤醒消息要求先核对现状、别重做已生效的操作", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  markSessionRunStarted({ sessionId: "s1", cwd, sessionFile: sessionFile("s1") });
  const [run] = readInterruptedRuns();
  const message = restartRecoveryMessage(run);
  assert.match(message, /重启/);
  assert.match(message, /只读方式核对现状/);
  assert.match(message, /不要重做/);
});

test("关闭开关时不唤醒，但清空旧标记", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  markSessionRunStarted({ sessionId: "s1", cwd, sessionFile: sessionFile("s1") });
  const woken = [];
  const result = await recoverInterruptedSessionRuns({
    enabled: false,
    wake: async (input) => { woken.push(input.sessionId); },
  });
  assert.deepEqual(woken, []);
  assert.equal(result.skipped, 1);
  resetInterruptedRunsForTests();
  assert.deepEqual(readInterruptedRuns(), []);
});

test("逐条认领：只删掉这一条，其余留在文件里（中途退出也能继续）", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  for (const id of ["a", "b", "c"]) {
    markSessionRunStarted({ sessionId: id, cwd, sessionFile: sessionFile(id) });
  }
  const candidates = snapshotInterruptedRuns();
  assert.deepEqual(candidates.map((run) => run.sessionId), ["a", "b", "c"]);
  assert.equal(claimInterruptedRun(candidates[0]).sessionId, "a");
  // 模拟「投递第一条时进程再次退出」：丢掉进程内缓存，只从磁盘读
  resetInterruptedRunsForTests();
  assert.deepEqual(readInterruptedRuns().map((run) => run.sessionId).sort(), ["b", "c"]);
  assert.equal(claimInterruptedRun(candidates[1]).sessionId, "b");
  resetInterruptedRunsForTests();
  assert.deepEqual(readInterruptedRuns().map((run) => run.sessionId), ["c"]);
});

test("同一会话的新一轮不会被旧快照认领掉", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  markSessionRunStarted({ sessionId: "a", cwd, sessionFile: sessionFile("a") });
  const [snapshot] = snapshotInterruptedRuns();
  // 这一轮已经结束、同一会话又开了新的一轮（startedAt 变了）
  markSessionRunSettled("a");
  markSessionRunStarted({ sessionId: "a", cwd, sessionFile: sessionFile("a") });
  assert.equal(claimInterruptedRun({ ...snapshot, startedAt: "2000-01-01T00:00:00.000Z" }), null);
  assert.deepEqual(readInterruptedRuns().map((run) => run.sessionId), ["a"], "新的一轮仍留在记录里");
  assert.equal(claimInterruptedRun(readInterruptedRuns()[0]).sessionId, "a");
  assert.deepEqual(readInterruptedRuns(), []);
});

test("等待恢复期间用户新开的会话，标记不会被本次恢复吃掉", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  markSessionRunStarted({ sessionId: "a", cwd, sessionFile: sessionFile("a") });
  let running = null;
  let waits = 0;
  const woken = [];
  await recoverInterruptedSessionRuns({
    enabled: true,
    gapMs: 0,
    turnPollMs: 1,
    turnWaitTimeoutMs: 60_000,
    wake: async (input) => {
      woken.push(input.sessionId);
      running = input.sessionId;
    },
    getSession: (id) => ({
      isAlive: () => true,
      isRunning: () => running === id,
      isAwaitingInput: () => false,
    }),
    sleep: async () => {
      waits += 1;
      // 等 a 跑完的这段时间里，a 结束、用户开了新会话 c 并开跑
      running = "c";
      markSessionRunStarted({ sessionId: "c", cwd, sessionFile: sessionFile("c") });
    },
  });
  assert.equal(waits, 1);
  assert.deepEqual(woken, ["a"], "c 不是启动时的候选，不能被唤醒");
  assert.deepEqual(readInterruptedRuns().map((run) => run.sessionId), ["c"], "c 的标记必须留着");
});

for (const timeoutMs of [undefined, 0]) {
  test(`并发恢复最多四个，任意一个结束就补下一条（等待上限 ${timeoutMs ?? "默认"}）`, async (t) => {
    const { cwd, sessionFile } = scratch(t);
    for (const id of ["a", "b", "c", "d", "e", "f"]) {
      markSessionRunStarted({ sessionId: id, cwd, sessionFile: sessionFile(id) });
    }
    const running = new Set();
    const woken = [];
    let finishing = false;
    let peak = 0;
    const recovery = recoverInterruptedSessionRuns({
      enabled: true,
      gapMs: 0,
      turnWaitTimeoutMs: timeoutMs,
      sleep: nextTurn,
      wake: async (input) => {
        woken.push(input.sessionId);
        if (!finishing) running.add(input.sessionId);
        peak = Math.max(peak, running.size);
      },
      getSession: (id) => ({
        isAlive: () => true,
        isRunning: () => running.has(id),
        isAwaitingInput: () => false,
      }),
    });
    try {
      await waitUntil(() => woken.length >= 4);
      // 给等待超时与其他 worker 一次推进机会，超时也不能放出第五个名额。
      await nextTurn();
      assert.deepEqual(woken, ["a", "b", "c", "d"]);
      assert.deepEqual(readInterruptedRuns().map((run) => run.sessionId), ["e", "f"], "没轮到的记录不能提前认领");

      running.delete("b");
      await waitUntil(() => woken.length >= 5);
      assert.deepEqual(woken, ["a", "b", "c", "d", "e"]);
      assert.equal(running.has("a"), true, "第一条长任务仍在跑，不应挡住后面的恢复");
      assert.deepEqual(readInterruptedRuns().map((run) => run.sessionId), ["f"]);

      running.delete("c");
      await waitUntil(() => woken.length >= 6);
      assert.deepEqual(woken, ["a", "b", "c", "d", "e", "f"]);
      assert.equal(peak, 4, "运行中的恢复会话不能超过四个");
    } finally {
      finishing = true;
      running.clear();
      const result = await recovery;
      assert.deepEqual(result, { recovered: 6, failed: 0, skipped: 0 });
    }
  });
}

test("初始化等待占用并发名额，初始化失败重试后仍失败才恢复下一条", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  for (const id of ["a", "b", "c", "d", "e"]) {
    markSessionRunStarted({ sessionId: id, cwd, sessionFile: sessionFile(id) });
  }
  const woken = [];
  const attempts = new Map();
  const gates = new Map();
  let finishing = false;
  const recovery = recoverInterruptedSessionRuns({
    enabled: true,
    gapMs: 0,
    wake: async (input) => {
      woken.push(input.sessionId);
      if (finishing) return;
      const attempt = (attempts.get(input.sessionId) ?? 0) + 1;
      attempts.set(input.sessionId, attempt);
      const gate = Promise.withResolvers();
      gates.set(`${input.sessionId}:${attempt}`, gate);
      await gate.promise;
      if (input.sessionId === "b") throw new Error("初始化失败");
    },
    getSession: () => undefined,
  });
  try {
    await waitUntil(() => woken.length >= 4);
    await nextTurn();
    assert.deepEqual(woken, ["a", "b", "c", "d"]);
    // 初始化期间记录都还在磁盘上，不能提前消费。
    assert.deepEqual(readInterruptedRuns().map((run) => run.sessionId), ["a", "b", "c", "d", "e"]);
    gates.get("b:1").reject(new Error("初始化失败"));
    await waitUntil(() => woken.length >= 5);
    assert.deepEqual(woken, ["a", "b", "c", "d", "b"], "未投递的失败允许重试一次");
    gates.get("b:2").reject(new Error("初始化失败"));
    await waitUntil(() => woken.length >= 6);
    assert.deepEqual(woken, ["a", "b", "c", "d", "b", "e"]);
  } finally {
    finishing = true;
    for (const gate of gates.values()) gate.resolve();
    const result = await recovery;
    assert.deepEqual(result, { recovered: 4, failed: 1, skipped: 0 });
    assert.deepEqual(readInterruptedRuns().map((run) => run.sessionId), ["b"], "两次都没投递的 b 保留记录");
  }
});

test("四个 worker 共用启动间隔，初始化等待不会挡住其他名额", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  for (const id of ["a", "b", "c", "d"]) {
    markSessionRunStarted({ sessionId: id, cwd, sessionFile: sessionFile(id) });
  }
  const woken = [];
  const gaps = [];
  const ready = Promise.withResolvers();
  let finishing = false;
  const recovery = recoverInterruptedSessionRuns({
    enabled: true,
    gapMs: 17,
    wake: async (input) => {
      woken.push(input.sessionId);
      await ready.promise;
    },
    getSession: () => undefined,
    sleep: (ms) => {
      assert.equal(ms, 17);
      if (finishing) return Promise.resolve();
      const gap = Promise.withResolvers();
      gaps.push(gap);
      return gap.promise;
    },
  });
  try {
    for (let started = 1; started < 4; started += 1) {
      await waitUntil(() => woken.length >= started && gaps.length >= started);
      assert.equal(woken.length, started, "下一条必须等全局启动间隔，不能四个 worker 同时启动");
      gaps[started - 1].resolve();
    }
    await waitUntil(() => woken.length >= 4);
    assert.deepEqual(woken, ["a", "b", "c", "d"], "第一条仍在等待初始化时，其他三个也能开始恢复");
  } finally {
    finishing = true;
    for (const gap of gaps) gap.resolve();
    ready.resolve();
    assert.deepEqual(await recovery, { recovered: 4, failed: 0, skipped: 0 });
  }
});

test("等轮次结束时 wrapper 被关闭、或会话停下来等用户回答，都不再等", async () => {
  const { waitForTurnEnd } = await jiti.import("./restart-recovery.ts");
  let sleeps = 0;
  const sleep = async () => { sleeps += 1; };
  assert.equal(await waitForTurnEnd("a", {
    sleep, pollMs: 1, getSession: () => undefined,
  }), "closed");
  assert.equal(await waitForTurnEnd("a", {
    sleep, pollMs: 1, turnWaitTimeoutMs: 5_000,
    getSession: () => ({ isAlive: () => true, isRunning: () => true, isAwaitingInput: () => true }),
  }), "awaiting-input");
  assert.equal(sleeps, 0, "这两种情况不该再等下一轮轮询");
  // 一直跑：到期限就放弃等待，让恢复流程继续
  assert.equal(await waitForTurnEnd("a", {
    sleep, pollMs: 1, turnWaitTimeoutMs: 2,
    now: ((calls) => () => (calls += 10, calls))(0),
    getSession: () => ({ isAlive: () => true, isRunning: () => true, isAwaitingInput: () => false }),
  }), "timeout");
});

test("恢复记录缓存在 globalThis 上：热更新后新旧实例不会互相覆盖", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  // moduleCache:false 让每次 import 都是一个新的模块实例，等价于热更新前后的两份代码
  const older = await jiti.import("./restart-recovery.ts");
  const newer = await jiti.import("./restart-recovery.ts");
  // 旧实例先读一次（缓存空快照），随后新实例登记了 b
  assert.deepEqual(older.readInterruptedRuns(), []);
  newer.markSessionRunStarted({ sessionId: "b", cwd, sessionFile: sessionFile("b") });
  // 旧实例再登记 a：若各自持有快照，这里会按 {} 重写文件，把 b 覆盖掉
  older.markSessionRunStarted({ sessionId: "a", cwd, sessionFile: sessionFile("a") });
  assert.deepEqual(readInterruptedRuns().map((run) => run.sessionId).sort(), ["a", "b"]);
  // 反向：旧实例结算 a，不能把 b 一起写没
  newer.markSessionRunSettled("a");
  assert.deepEqual(readInterruptedRuns().map((run) => run.sessionId), ["b"]);
});

test("最多恢复 MAX_RECOVERED_RUNS 个，其余留在记录里等下次", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  for (let index = 0; index < 12; index += 1) {
    markSessionRunStarted({ sessionId: `s${index}`, cwd, sessionFile: sessionFile(`s${index}`) });
  }
  const woken = [];
  const result = await recoverInterruptedSessionRuns({
    enabled: true,
    gapMs: 0,
    wake: async (input) => { woken.push(input.sessionId); },
  });
  assert.equal(woken.length, 10);
  assert.equal(result.recovered, 10);
  resetInterruptedRunsForTests();
  // 被上限挡下的 2 条仍在记录里，下次启动继续恢复
  assert.equal(readInterruptedRuns().length, 2);
});

test("永久删除会话后不再恢复它", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  markSessionRunStarted({ sessionId: "s1", cwd, sessionFile: sessionFile("s1") });
  forgetSessionRun("s1");
  assert.deepEqual(readInterruptedRuns(), []);
});

test("被 Leader 暂停的团队成员不会被重启恢复唤醒", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  const store = await jiti.import("./teams.ts");
  const team = await store.createTeam({
    name: "重启恢复组",
    leader: { sessionId: "team-leader", name: "leader", title: "Leader", cwd },
  });
  const member = await store.addTeamMember(team.id, { sessionId: "team-dev", name: "dev", title: "开发", cwd });
  await store.setTeamMemberPaused(team.id, member.id, true, { reason: "Leader 已叫停" });

  markSessionRunStarted({ sessionId: "team-dev", cwd, sessionFile: sessionFile("team-dev") });
  markSessionRunStarted({ sessionId: "plain", cwd, sessionFile: sessionFile("plain") });

  const woken = [];
  const result = await recoverInterruptedSessionRuns({
    enabled: true,
    gapMs: 0,
    wake: async (input) => {
      input.beforeDeliver?.();
      woken.push(input.sessionId);
    },
  });

  assert.deepEqual(woken, ["plain"], "暂停成员不被唤醒，普通会话照常恢复");
  assert.deepEqual(result, { recovered: 1, failed: 0, skipped: 1 });
});

test("认领后、投递前被 Leader 暂停：初始化完成也不投递", async (t) => {
  const { cwd, sessionFile } = scratch(t);
  const store = await jiti.import("./teams.ts");
  const team = await store.createTeam({
    name: "初始化期间暂停组",
    leader: { sessionId: "team-leader-2", name: "leader", title: "Leader", cwd },
  });
  const member = await store.addTeamMember(team.id, { sessionId: "team-dev-2", name: "dev", title: "开发", cwd });
  markSessionRunStarted({ sessionId: "team-dev-2", cwd, sessionFile: sessionFile("team-dev-2") });

  let delivered = false;
  const result = await recoverInterruptedSessionRuns({
    enabled: true,
    gapMs: 0,
    wake: async (input) => {
      // 模拟 wakeSession() 等扩展初始化期间 Leader 按了暂停
      await store.setTeamMemberPaused(team.id, member.id, true, { reason: "初始化期间暂停" });
      input.beforeDeliver?.();
      delivered = true;
    },
  });

  assert.equal(delivered, false, "暂停后不能再把中断的回合叫起来");
  assert.equal(result.recovered, 0);
  assert.equal(result.skipped, 1);
});

test("开关默认开启、可关闭，文件损坏按关闭处理", async (t) => {
  scratch(t);
  assert.equal(isRestartRecoveryEnabled(), true);
  assert.equal(writeRestartRecoveryEnabled(false), false);
  assert.equal(isRestartRecoveryEnabled(), false);
  assert.equal(writeRestartRecoveryEnabled(true), true);
  writeFileSync(getRestartRecoverySettingsPath(), "{not json");
  assert.equal(isRestartRecoveryEnabled(), false);
});
