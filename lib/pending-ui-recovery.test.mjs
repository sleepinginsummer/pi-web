import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { notifyAwaitingInput, watchMissingUi } = await jiti.import("./pending-ui-recovery.ts");
const { STREAM_OPEN, STREAM_CONNECTING } = await jiti.import("./sse-broker-client.ts");

function setup(t) {
  const events = [];
  const target = { sessionId: "a", source: { readyState: STREAM_OPEN, lastActivityAt: 0 }, connected: true };
  const stop = watchMissingUi(
    () => target.hasDialog ? null : target,
    async (id) => { events.push(`replay ${id}`); },
    (id) => events.push(`connect ${id}`),
  );
  t.after(stop);
  return { target, events };
}

test("名单不变也会补回漏掉的交互，已有弹窗和其他会话不重放", async (t) => {
  const { target, events } = setup(t);
  notifyAwaitingInput(["b"], 0);
  target.hasDialog = true;
  notifyAwaitingInput(["a"], 2500);
  assert.deepEqual(events, []);
  target.hasDialog = false;
  notifyAwaitingInput(["a"], 5000);
  await setImmediate();
  notifyAwaitingInput(["a"], 7500);
  target.hasDialog = true;
  notifyAwaitingInput(["a"], 10000);
  assert.deepEqual(events, ["replay a"]);
});

test("重放后只有同一条已握手且持续静默的连接才重建", async (t) => {
  const { target, events } = setup(t);
  target.source.readyState = STREAM_CONNECTING;
  notifyAwaitingInput(["a"], 0);
  assert.deepEqual(events, []);
  target.source.readyState = STREAM_OPEN;
  notifyAwaitingInput(["a"], 2500);
  await setImmediate();
  target.source.lastActivityAt = 4000;
  notifyAwaitingInput(["a"], 7500);
  await setImmediate();
  target.source = { ...target.source };
  notifyAwaitingInput(["a"], 12500);
  await setImmediate();
  notifyAwaitingInput(["a"], 17500);
  assert.deepEqual(events, ["replay a", "replay a", "replay a", "connect a"]);
});

test("在途重放不并发，卸载中止请求并停止监听", () => {
  const signals = [];
  const stop = watchMissingUi(
    () => ({ sessionId: "a", source: { readyState: STREAM_OPEN }, connected: true }),
    (_, signal) => { signals.push(signal); return new Promise(() => {}); },
    () => assert.fail("不应重连"),
  );
  notifyAwaitingInput(["a"], 0);
  notifyAwaitingInput(["a"], 6000);
  stop();
  notifyAwaitingInput(["a"], 12000);
  assert.equal(signals.length, 1);
  assert.ok(signals[0].aborted);
});
