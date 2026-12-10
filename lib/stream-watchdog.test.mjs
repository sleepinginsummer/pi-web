import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { EVENT_STREAM_STALE_MS, EVENT_STREAM_STALE_CHECK_MS, streamWatchdogVerdict } =
  await jiti.import("./stream-watchdog.ts");
const { STREAM_OPEN, STREAM_CONNECTING, STREAM_CLOSED } = await jiti.import("./sse-broker-client.ts");

const base = {
  now: 1_000_000,
  readyState: STREAM_OPEN,
  lastActivityAt: 1_000_000,
  repairing: false,
  visible: true,
  online: true,
};

test("自以为连着却静默超过 2.5 个心跳就重建", () => {
  assert.equal(streamWatchdogVerdict({ ...base, lastActivityAt: base.now - EVENT_STREAM_STALE_MS }), "none", "刚好到阈值还不算死");
  assert.equal(streamWatchdogVerdict({ ...base, lastActivityAt: base.now - EVENT_STREAM_STALE_MS - 1 }), "repair");
  assert.equal(streamWatchdogVerdict(base), "none", "刚收到帧（含心跳）的流不动");
  assert.ok(EVENT_STREAM_STALE_CHECK_MS > 0 && EVENT_STREAM_STALE_CHECK_MS < EVENT_STREAM_STALE_MS, "巡检要比重建阈值更频繁");
});

test("握手中与等额度只看不插手，交回给握手期限与 broker", () => {
  // 重建后卡在 CONNECTING：这里等 45 秒的握手期限给结论，超时结果会把 source 释放掉，
  // 下一轮巡检才会重新落回「没有流 + 还在修」。
  assert.equal(streamWatchdogVerdict({ ...base, readyState: STREAM_CONNECTING, lastActivityAt: 0 }), "wait");
});

test("没有流时只接自己没修完的那次重建，空闲关闭不被拉起", () => {
  // prompt_done 后的宽限期会正常关闭事件流：那不是故障，不能被巡检重新连上。
  assert.equal(streamWatchdogVerdict({ ...base, readyState: null }), "none");
  assert.equal(streamWatchdogVerdict({ ...base, readyState: STREAM_CLOSED }), "none");
  // 重建失败（服务端重启、网络刚恢复）时不能停在"没有流"的状态，否则下一次 ask 只能靠刷新。
  assert.equal(streamWatchdogVerdict({ ...base, readyState: null, repairing: true }), "repair");
  assert.equal(streamWatchdogVerdict({ ...base, readyState: STREAM_CLOSED, repairing: true }), "repair");
});

test("后台标签页与离线时不重建", () => {
  const stale = { ...base, lastActivityAt: 0, repairing: true, readyState: null };
  assert.equal(streamWatchdogVerdict({ ...stale, visible: false }), "none");
  assert.equal(streamWatchdogVerdict({ ...stale, online: false }), "none");
});
