import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

/**
 * 行为测试：直接执行生产里的 `repairEventStream`，只替换 React 容器与网络。
 *
 * 钉住的是「重建之后握手一直没回应」这条路径：`connectEvents` 只 resolve `{ status: "timeout" }`，
 * 不抛异常也不关连接，source 会一直停在 CONNECTING。若不释放它，巡检会一直跳过（非 OPEN），
 * 修复标记也就永远推不动——表现为 ask 请求收不到、也不重连，只能刷新。
 */
const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");

function compileRepair() {
  const marker = "const repairEventStream = useCallback(";
  const start = source.indexOf(marker);
  const tail = "}, [closeEvents, connectEvents]);";
  const end = source.indexOf(tail, start);
  assert.ok(start > 0 && end > start, "找不到 repairEventStream");
  const slice = source.slice(start, end + tail.length);
  return ts.transpileModule(slice, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
}

/**
 * 一个「重建刚开始」的现场。`connectEvents` 模仿真实实现：先把本次连接登记进两个 ref，
 * 再返回握手结论（超时/关闭/启动失败都只 resolve，不抛）。
 */
function setup(status, extra = {}) {
  const stream = { readyState: 0, closed: false, close() { this.closed = true; this.readyState = 2; } };
  const eventSourceRef = { current: null };
  const eventStreamConnectionRef = { current: null };
  const streamRepairRef = { current: false };
  const result = { status, source: stream, ...extra };
  let closes = 0;
  const closeEvents = () => {
    closes += 1;
    eventSourceRef.current?.close();
    eventSourceRef.current = null;
    eventStreamConnectionRef.current = null;
  };
  const connectEvents = async () => {
    eventSourceRef.current = stream;
    eventStreamConnectionRef.current = { source: stream, settled: false };
    return result;
  };
  const make = new Function(
    "useCallback", "closeEvents", "connectEvents", "console",
    "sessionIdRef", "eventStreamConnectionRef", "eventSourceRef", "streamRepairRef",
    `${compileRepair()}\nreturn repairEventStream;`,
  );
  const repairEventStream = make(
    (callback) => callback,
    closeEvents,
    connectEvents,
    console,
    { current: "session-1" }, eventStreamConnectionRef, eventSourceRef, streamRepairRef,
  );
  return {
    repairEventStream, stream, eventSourceRef, eventStreamConnectionRef, streamRepairRef, result,
    closes: () => closes,
  };
}

/** repairEventStream 不返回 promise：让它的 then/catch 落地。 */
async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

test("握手超时后释放挂住的 source 并保留修复标记，下一轮巡检才能重建", async () => {
  const f = setup("timeout");
  // CONNECTING（既没 connected 也没 error，握手期限到点只 resolve 不抛）。
  assert.equal(f.stream.readyState, 0);
  await f.repairEventStream("session-1");
  await settle();

  assert.equal(f.streamRepairRef.current, true, "还要重试，标记不能收");
  assert.equal(f.stream.closed, true, "卡在 CONNECTING 的 source 必须释放");
  assert.equal(f.eventSourceRef.current, null, "引用清掉后巡检才走「没有流 + 还在修」");
  assert.equal(f.eventStreamConnectionRef.current, null);
});

test("流被判定关闭时同样释放，留着标记继续重试", async () => {
  const f = setup("closed");
  await f.repairEventStream("session-1");
  await settle();
  assert.equal(f.streamRepairRef.current, true);
  assert.equal(f.stream.closed, true);
  assert.equal(f.eventSourceRef.current, null);
});

test("真的连上了就不动引用，标记由 connected 事件收起", async () => {
  const f = setup("connected");
  f.streamRepairRef.current = true;
  await f.repairEventStream("session-1");
  await settle();

  assert.equal(f.stream.closed, false, "连上的流不能被关掉");
  assert.equal(f.eventSourceRef.current, f.stream);
  assert.equal(f.closes(), 1, "只有重建开始时那一次 closeEvents");
});

test("启动失败不再叠加重试，交给提示与 broker", async () => {
  const f = setup("startup_error", { retryable: true });
  f.streamRepairRef.current = true;
  await f.repairEventStream("session-1");
  await settle();
  assert.equal(f.streamRepairRef.current, false, "启动失败已经有提示，不该让巡检反复重建");
});

test("已被更新的一次建连取代时不碰当前引用，只收掉自己那条", async () => {
  const stale = { readyState: 0, closed: false, close() { this.closed = true; } };
  const current = { readyState: 1, closed: false, close() { this.closed = true; } };
  const eventSourceRef = { current: null };
  const eventStreamConnectionRef = { current: null };
  let closes = 0;
  const closeEvents = () => {
    closes += 1;
    eventSourceRef.current = null;
    eventStreamConnectionRef.current = null;
  };
  // 这次重建自己超时了，但在它出结论之前，另一条路径（用户发送 / 又一次重建）已经装上了新连接。
  const connectEvents = async () => {
    eventSourceRef.current = current;
    eventStreamConnectionRef.current = { source: current, settled: false };
    return { status: "timeout", source: stale };
  };
  const make = new Function(
    "useCallback", "closeEvents", "connectEvents", "console",
    "sessionIdRef", "eventStreamConnectionRef", "eventSourceRef", "streamRepairRef",
    `${compileRepair()}\nreturn repairEventStream;`,
  );
  const repairEventStream = make(
    (callback) => callback, closeEvents, connectEvents, console,
    { current: "session-1" }, eventStreamConnectionRef, eventSourceRef, { current: true },
  );
  await repairEventStream("session-1");
  await settle();

  assert.equal(current.closed, false, "新连接不能被我这次的旧结果关掉");
  assert.equal(eventSourceRef.current, current);
  assert.equal(eventStreamConnectionRef.current.source, current);
  assert.equal(stale.closed, true, "自己那条超时的 source 要收掉");
  assert.equal(closes, 1, "只在重建开始时关过一次，没有关掉新连接");
});
