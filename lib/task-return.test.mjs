import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { readTaskReturn, hasUnansweredAsk, parseTaskDuration } = await createJiti(import.meta.url).import("./task-return.ts");

const command = (overrides = {}) => ({
  role: "custom",
  customType: "pi-web:background-command",
  display: true,
  content: '✅ Background command [8d654ef6] "syynas e2e (test fixes)" exited with code 0 after 4m22s\n$ node e2e/run.mjs\n\nLast output:\n```\n88 passed\n```',
  details: { commandId: "8d654ef6", kind: "exit", status: "exited", exitCode: 0, delivery: "followUp" },
  timestamp: 1_700_000_000_000,
  ...overrides,
});

test("后台命令：details 里的状态、退出码、label、耗时和结束时间", () => {
  const info = readTaskReturn(command({
    details: { commandId: "8d654ef6", kind: "exit", status: "exited", exitCode: 0, delivery: "followUp", label: "syynas e2e", durationMs: 262_000, endedAt: 1_700_000_001_000 },
  }));
  assert.deepEqual(info, { kind: "command", name: "syynas e2e", state: "done", exitCode: 0, durationMs: 262_000, endedAt: 1_700_000_001_000 });
});

test("后台命令：旧消息没有 label 和耗时，从正文标题里读", () => {
  const info = readTaskReturn(command());
  assert.equal(info.kind, "command");
  assert.equal(info.name, "syynas e2e (test fixes)");
  assert.equal(info.state, "done");
  assert.equal(info.exitCode, 0);
  assert.equal(info.durationMs, 262_000);
  assert.equal(info.endedAt, 1_700_000_000_000);
});

test("后台命令：失败、被停止、被中断、还在跑", () => {
  assert.equal(readTaskReturn(command({ details: { status: "failed", exitCode: 1 } })).state, "failed");
  assert.equal(readTaskReturn(command({ details: undefined, content: '❌ Background command [x] "lint" exited with code 1 after 1m47s' })).state, "failed");
  assert.equal(readTaskReturn(command({ details: undefined, content: '⏹ Background command [x] "lint" stopped by the user after 12s' })).state, "stopped");
  assert.equal(readTaskReturn(command({ details: undefined, content: "⚠️ Background command [x] was interrupted by a pi-web restart after 3m" })).state, "interrupted");
  const running = readTaskReturn(command({ details: { kind: "check-in", status: "running" }, content: "⏳ Background command [x] running for 5m00s" }));
  assert.equal(running.state, "running");
});

test("后台命令：状态说成功但退出码不是 0 时按失败算", () => {
  assert.equal(readTaskReturn(command({ details: { status: "exited", exitCode: 2 } })).state, "failed");
});

test("后台命令：没有 label 时用命令本身的第一行", () => {
  const info = readTaskReturn(command({ details: undefined, content: "✅ Background command [x] exited with code 0 after 5s\n$ npm run lint -- --fix\n" }));
  assert.equal(info.name, "npm run lint -- --fix");
});

test("后台命令：读不出状态就不当成任务返回的消息", () => {
  assert.equal(readTaskReturn(command({ content: "something else", details: {} })), null);
});

test("定时任务：名字来自 details，没有就来自正文", () => {
  const withDetails = readTaskReturn({ role: "custom", customType: "pi-web:scheduled-task", display: true, content: "⏰ Scheduled task …", details: { taskId: "t1", name: "每 10 分钟检查发布" }, timestamp: 5 });
  assert.deepEqual(withDetails, { kind: "scheduled", name: "每 10 分钟检查发布", state: "done", endedAt: 5 });
  const fromText = readTaskReturn({ role: "custom", customType: "pi-web:scheduled-task", display: true, content: '⏰ Scheduled task "检查 Run 90" [t1] fired (cron "*/10 * * * *").' });
  assert.equal(fromText.name, "检查 Run 90");
});

test("review 报告与子代理回报", () => {
  const review = readTaskReturn({ role: "custom", customType: "session-review-report", display: true, content: "本次审查未发现…", details: { continueDialogue: false }, timestamp: 9 });
  assert.deepEqual(review, { kind: "review", state: "done", endedAt: 9 });
  const subagent = readTaskReturn({
    role: "custom",
    customType: "pi-web:subagent-notification",
    display: true,
    content: "子代理完成",
    details: { description: "跑 e2e", profile: "worker", status: "completed", createdAt: "2026-01-01T00:00:00.000Z", completedAt: "2026-01-01T00:02:10.000Z" },
    timestamp: 7,
  });
  assert.deepEqual(subagent, { kind: "subagent", name: "跑 e2e", state: "done", durationMs: 130_000, endedAt: Date.parse("2026-01-01T00:02:10.000Z") });
  assert.equal(readTaskReturn({ role: "custom", customType: "subagent-notification", display: true, details: { status: "failed" } }).state, "failed");
  assert.equal(readTaskReturn({ role: "custom", customType: "subagent-notification", display: true, details: { status: "aborted" } }).state, "stopped");
});

test("团队消息、重启恢复、压缩摘要、未知扩展和隐藏消息都不算", () => {
  for (const customType of ["pi-web:team-message", "pi-web:restart-recovery", "compaction", "shadow-report", "acme:deploy"]) {
    assert.equal(readTaskReturn({ role: "custom", customType, display: true, content: "x" }), null, customType);
  }
  assert.equal(readTaskReturn(command({ display: false })), null);
  assert.equal(readTaskReturn({ role: "user", content: "hi" }), null);
});

test("耗时文本还原成毫秒", () => {
  assert.equal(parseTaskDuration("4m22s"), 262_000);
  assert.equal(parseTaskDuration("1h05m"), 3_900_000);
  assert.equal(parseTaskDuration("45s"), 45_000);
  assert.equal(parseTaskDuration("soon"), undefined);
});


test("未回答的问卷让这一轮不能折叠", () => {
  const ask = (id) => ({ role: "assistant", content: [{ type: "toolCall", toolCallId: id, toolName: "ask_user_question", input: {} }] });
  const messages = [{ role: "custom" }, ask("a1"), { role: "toolResult", toolCallId: "a1" }, ask("a2")];
  assert.equal(hasUnansweredAsk(messages, 0, 4, new Set(["a1"])), true);
  assert.equal(hasUnansweredAsk(messages, 0, 4, new Set(["a1", "a2"])), false);
  assert.equal(hasUnansweredAsk(messages, 0, 3, new Set(["a1"])), false, "范围之外的调用不算");
  assert.equal(hasUnansweredAsk([{ role: "assistant", content: [{ type: "toolCall", toolCallId: "b", toolName: "bash" }] }], 0, 1, new Set()), false);
});

const { taskReturnSources, taskReturnRuns } = await createJiti(import.meta.url).import("./task-return.ts");


test("结束回报更新同一命令的旧进度条，不改变历史消息与折叠计数", () => {
  const checkIn = command({ content: '⏳ Background command [a] "CI" running for 5m00s', details: { commandId: "a", status: "running" } });
  const other = command({ ...checkIn, details: { commandId: "b", status: "running" } });
  for (const [status, exitCode, expected] of [["failed", 1, "failed"], ["exited", 0, "done"], ["stopped", null, "stopped"], ["interrupted", null, "interrupted"]]) {
    const terminal = command({ details: { commandId: "a", status, exitCode, durationMs: 424_372, endedAt: 99 } });
    const sources = taskReturnSources([checkIn, other, terminal]);
    assert.equal(sources.displayInfos[0].state, expected);
    assert.equal(sources.displayInfos[0].exitCode, exitCode);
    assert.equal(sources.displayInfos[0].durationMs, 424_372);
    assert.equal(sources.displayInfos[0].endedAt, 99);
    assert.equal(sources.displayInfos[1].state, "running", "同名的不同任务仍独立");
    assert.equal(sources.infos[0].state, "running", "进度提醒不重复计入结束任务数");
    assert.equal(checkIn.details.status, "running", "原始历史不变");
  }
});

test("旧消息用标题中的命令 ID 关联，缺少结束回报时不猜测成功或失败", () => {
  const checkIn = command({ details: undefined, content: '⏳ Background command [old] "CI" running for 7m00s' });
  assert.equal(taskReturnSources([checkIn]).displayInfos[0].state, "running");
  const terminal = command({ details: undefined, content: '❌ Background command [old] "CI" exited with code 1 after 7m04s' });
  assert.equal(taskReturnSources([checkIn, terminal]).displayInfos[0].state, "failed");
});
test("连续任务没有回复、review 只返回报告时仍各自形成展示边界", () => {
  const review = { role: "custom", customType: "session-review-report", display: true, content: "报告" };
  const messages = [{ role: "user" }, { role: "assistant", stopReason: "stop" }, command(), command(), review];
  const sources = taskReturnSources(messages);
  assert.deepEqual(sources.ownAnchors, [false, false, true, true, true]);
  assert.equal(sources.infos[4].kind, "review");
});

test("运行中插入的任务不能折掉用户的回合，团队对话与手动命令断开任务串", () => {
  const sources = taskReturnSources([
    { role: "user" }, { role: "assistant", stopReason: "toolUse" }, command(),
    { role: "assistant", stopReason: "stop" }, command(),
    { role: "custom", customType: "pi-web:team-message", display: true }, command(),
    { role: "bashExecution" }, command(),
  ]);
  assert.deepEqual(sources.ownAnchors, [false, false, false, false, true, false, false, false, false]);
});

test("任务串只合并窗口内相邻的任务，普通回合与未完成回合断开，索引只出现一次", () => {
  const task = { kind: "command", state: "done" };
  const infos = [null, task, task, task, null, task, task, null];
  assert.deepEqual(taskReturnRuns(infos, 0, 8), [
    { start: 0, end: 1 }, { start: 1, end: 4 }, { start: 4, end: 5 },
    { start: 5, end: 7 }, { start: 7, end: 8 },
  ]);
  const window = taskReturnRuns(infos, 2, 6);
  assert.deepEqual(window, [{ start: 2, end: 4 }, { start: 4, end: 5 }, { start: 5, end: 6 }]);
  assert.deepEqual(window.flatMap(({ start, end }) => Array.from({ length: end - start }, (_, i) => i + start)), [2, 3, 4, 5]);
});

const { taskReturnRevealToken, canFoldTaskReturnGroup, taskTurnTrailingReplyIndex } = await createJiti(import.meta.url).import("./task-return.ts");

test("阅读恢复锚点同时命中较早任务串与任务回合，只展开锚点所属的范围", () => {
  const entryIds = ["user", "wake-early", "answer-early", "wake-latest", "answer-latest"];
  const position = { atBottom: false, anchorEntryId: "answer-early", anchorOffset: -120 };
  const targets = [null, null, { entryId: position.anchorEntryId, token: position }];
  assert.equal(taskReturnRevealToken(entryIds, 1, 5, targets), position, "外层任务串接到恢复请求");
  assert.equal(taskReturnRevealToken(entryIds, 1, 3, targets), position, "内层目标回合接到同一请求");
  assert.equal(taskReturnRevealToken(entryIds, 3, 5, targets), undefined, "无关回合保持收起");
});

test("独立任务正文接收搜索请求身份；定位清除后不重复发出展开信号", () => {
  const search = { entryId: "steer-report", blockIndex: 0 };
  assert.equal(taskReturnRevealToken(["steer-report"], 0, 1, [{ entryId: search.entryId, token: search }]), search);
  assert.equal(taskReturnRevealToken(["steer-report"], 0, 1, [null]), undefined);
});

test("任务回合尾部的手动 ! 命令不得被任务吞入；运行、错误与未完成工具仍不折叠", () => {
  const wake = command();
  const answer = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] };
  const group = { start: 0, end: 3, isLiveTail: false };
  const messages = [wake, answer, { role: "bashExecution", command: "echo manual", output: "manual output" }];
  assert.equal(canFoldTaskReturnGroup(messages, group, new Map()), false);
  assert.equal(canFoldTaskReturnGroup(messages, { ...group, end: 2 }, new Map()), true, "检查只限于当前组");
  assert.equal(canFoldTaskReturnGroup([wake, answer], { ...group, end: 2, isLiveTail: true }, new Map()), false);
  assert.equal(canFoldTaskReturnGroup([wake, { ...answer, stopReason: "error" }], { ...group, end: 2 }, new Map()), false);
  const ask = { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", toolName: "ask_user_question", toolCallId: "ask" }] };
  assert.equal(canFoldTaskReturnGroup([wake, ask], { ...group, end: 2 }, new Map()), false);
});

const { getTurnAnchors } = await createJiti(import.meta.url).import("./message-display.ts");
const { buildMessageRenderGroups } = await createJiti(import.meta.url).import("./message-render-groups.ts");
function taskGroups(messages) {
  const sources = taskReturnSources(messages);
  const anchors = getTurnAnchors(messages);
  const { groups } = buildMessageRenderGroups(messages, {
    isAnchor: (_message, index) => anchors[index] || sources.ownAnchors[index],
    findFinalAssistantIndex: (items, start, end) => {
      for (let index = end - 1; index > start; index--) if (items[index].role === "assistant") return index;
      return -1;
    },
    busy: false, lastAnchorIndex: -1,
  });
  const eligible = groups.map((group) => sources.ownAnchors[group.start] && canFoldTaskReturnGroup(messages, group, new Map()) ? sources.infos[group.start] : null);
  return { groups, eligible, runs: taskReturnRuns(eligible, 0, groups.length) };
}

test("运行中 check-in 回复结束后仍独立显示，后续任务不能将它计入成功或失败", () => {
  const checkIn = command({ content: '⏳ Background command [long] "long test" running for 2m00s', details: { kind: "check-in", status: "running", commandId: "long" } });
  const answer = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "still waiting" }] };
  const failed = command({ details: { status: "failed", exitCode: 1 } });
  const messages = [checkIn, answer, checkIn, answer, failed, answer];
  const { eligible, runs } = taskGroups(messages);
  assert.deepEqual(eligible.map((info) => info?.state ?? null), [null, null, "failed"]);
  assert.deepEqual(runs, [{ start: 0, end: 1 }, { start: 1, end: 2 }, { start: 2, end: 3 }]);
});

test("任务最终回复后没有后续回答的可见非任务消息保持可见，隐藏消息不影响折叠", () => {
  const answer = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] };
  const notice = { role: "custom", customType: "acme:notice", display: true, content: "must remain visible" };
  const visible = taskGroups([command(), answer, notice]);
  assert.deepEqual(visible.groups.map(({ start, end }) => [start, end]), [[0, 3]], "通知仍然处在原任务组的末尾");
  assert.equal(visible.eligible[0], null, "不能因为通知不是锚点，就随任务整轮隐藏");
  const hidden = taskGroups([command(), answer, { ...notice, display: false }]);
  assert.equal(hidden.eligible[0]?.state, "done", "display:false 的模型上下文消息不影响界面折叠");
});

// 任务回合整个折成一行事件条时，本轮最后的正式回复要留在折叠外面：
// 它就是用户要的结论，藏在「后台 bash」那行后面得点开才看得到。
test("任务回合末尾的正式回复不随任务条折叠，工具调用与空正文不算回复", () => {
  const wake = { role: "custom", display: true, content: "后台 bash 跑完了" };
  const reply = { role: "assistant", content: [{ type: "text", text: "部署成功，服务已起来" }] };
  const group = { start: 0, end: 2 };
  assert.equal(taskTurnTrailingReplyIndex([wake, reply], group), 1);

  const toolOnly = { role: "assistant", content: [{ type: "toolCall", toolName: "bash", toolCallId: "t1" }] };
  assert.equal(taskTurnTrailingReplyIndex([wake, toolOnly], group), undefined);
  const blank = { role: "assistant", content: [{ type: "text", text: "   " }] };
  assert.equal(taskTurnTrailingReplyIndex([wake, blank], group), undefined);
  const thinking = { role: "assistant", content: [{ type: "thinking", thinking: "先这样" }] };
  assert.equal(taskTurnTrailingReplyIndex([wake, thinking], group), undefined);
  // 组里只有任务条，或最后一条是用户手动 ! 命令：没有可留出来的回复。
  assert.equal(taskTurnTrailingReplyIndex([wake], { start: 0, end: 1 }), undefined);
  const manual = { role: "bashExecution", content: "ls" };
  assert.equal(taskTurnTrailingReplyIndex([wake, manual], { start: 0, end: 2 }), undefined);
});
