import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
const submission = source.slice(source.indexOf("const submitAskQuestionnaire = useCallback"), source.indexOf("const handleExtensionUiRequest = useCallback"));
const compiled = ts.transpileModule(submission, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText;

// 运行实际提交回调；传输和逐题请求由测试控制，不必真的等 15 秒超时。
function setup(questions, { onReplay, onResponse, connect = async () => {} } = {}) {
  const askQuestionnaireRef = { current: { toolCallId: "ask-1", questions } };
  const sessionIdRef = { current: "session-1" };
  const queue = { current: [] };
  const waiter = { current: null };
  const responses = [];
  const replays = [];
  const seen = new Set();
  const enqueue = (request) => {
    if (seen.has(request.id)) return;
    seen.add(request.id);
    if (waiter.current) {
      const current = waiter.current;
      waiter.current = null;
      current.accept(request);
    } else queue.current.push(request);
  };
  const take = () => {
    const request = queue.current.shift();
    if (request) return Promise.resolve(request);
    return new Promise((resolve, reject) => {
      waiter.current = { accept: resolve, cancel: () => reject(new Error("cancelled")) };
    });
  };
  const clear = () => {
    askQuestionnaireRef.current = null;
    waiter.current?.cancel();
    waiter.current = null;
  };
  const deps = {
    useCallback: (callback) => callback,
    askQuestionnaireRef,
    sessionIdRef,
    askQuestionnaireRequestQueueRef: queue,
    askQuestionnaireRequestWaiterRef: waiter,
    ensureConnectedRef: { current: connect },
    setAskQuestionnaire: () => {},
    clearAskQuestionnaire: clear,
    takeAskQuestionnaireRequest: take,
    submittedAskToolCallIdsRef: { current: new Set() },
    sendAgentCommand: async (sid, command) => {
      replays.push({ sid, command });
      onReplay?.(enqueue, replays.length);
    },
    sendExtensionUiResponse: async (request, response) => {
      responses.push({ id: request.id, ...response });
      onResponse?.(enqueue, responses.length);
    },
  };
  const submit = new Function(...Object.keys(deps), `${compiled}\nreturn submitAskQuestionnaire;`)(...Object.values(deps));
  return { submit, enqueue, clear, responses, replays, sessionIdRef };
}

const select = (id) => ({ id, method: "select", options: ["Alpha", "Beta", "Type something."] });
const choice = { kind: "options", optionIndexes: [1] };
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("已有逐题请求直接提交，不额外建连或重放", async () => {
  const harness = setup([{}], { connect: () => assert.fail("不应额外等待建连") });
  harness.enqueue(select("q1"));
  assert.equal(await harness.submit([choice]), true);
  assert.deepEqual(harness.responses, [{ id: "q1", value: "Beta" }]);
  assert.equal(harness.replays.length, 0);
});

test("首题请求缺失时立即补取，不先空等 15 秒", async () => {
  const harness = setup([{}], { onReplay: (enqueue) => enqueue(select("q1")) });
  const submitted = harness.submit([choice]);
  try {
    await settle();
    assert.equal(harness.replays.length, 1, "缺失请求必须立即补取");
    assert.equal(await submitted, true);
  } finally {
    harness.clear();
  }
});

test("自定义输入与下一题丢失时分别立即补取，答案不前移", async () => {
  const harness = setup([{}, {}], {
    onReplay: (enqueue, index) => enqueue(index === 1 ? { id: "input-1", method: "input" } : select("q2")),
  });
  harness.enqueue(select("q1"));
  const submitted = harness.submit([{ kind: "custom", text: "我的答案" }, choice]);
  try {
    await settle();
    assert.equal(harness.replays.length, 2);
    assert.equal(await submitted, true);
    assert.deepEqual(harness.responses, [
      { id: "q1", value: "Type something." },
      { id: "input-1", value: "我的答案" },
      { id: "q2", value: "Beta" },
    ]);
  } finally {
    harness.clear();
  }
});

test("建连等待期间请求已到达，不再补发重放", async () => {
  const gate = Promise.withResolvers();
  const harness = setup([{}], { connect: () => gate.promise });
  const submitted = harness.submit([choice]);
  harness.enqueue(select("q1"));
  assert.equal(await submitted, true);
  gate.resolve();
  await settle();
  assert.equal(harness.replays.length, 0);
});

test("取消或切换会话后，迟到的建连不能再请求旧问卷", async () => {
  const gate = Promise.withResolvers();
  const harness = setup([{}], { connect: () => gate.promise });
  const submitted = harness.submit([choice]);
  harness.clear();
  harness.sessionIdRef.current = "session-2";
  gate.resolve();
  assert.equal(await submitted, false);
  await settle();
  assert.equal(harness.replays.length, 0);
  assert.equal(harness.responses.length, 0);
});
