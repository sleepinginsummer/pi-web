import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import { createTerminalRefit, createTerminalReplayGate, createTerminalWriter, terminalRequest } from "../lib/terminal-client.ts";

function refitFixture(viewportY = 4) {
  const renders = new Set();
  const frames = new Map();
  let frameId = 0;
  const buffer = { baseY: 4, viewportY };
  const terminal = {
    cols: 45, rows: 40, buffer: { active: buffer },
    onRender(fn) { renders.add(fn); return { dispose: () => renders.delete(fn) }; },
    scrollToBottom() { buffer.viewportY = buffer.baseY; },
  };
  const refit = createTerminalRefit(terminal, () => { terminal.cols = 34; terminal.rows = 29; buffer.baseY = 15; },
    (callback) => { frames.set(++frameId, callback); return frameId; }, (id) => frames.delete(id));
  return { refit, buffer, render: () => { for (const fn of renders) fn(); }, frame: () => { for (const [id, fn] of frames) { frames.delete(id); fn(); } } };
}

test("字号重排后等待绘制与视口同步结束，再恢复底部跟随", () => {
  const f = refitFixture();
  f.refit.refit();
  f.render();
  // 复现 xterm 随后拿旧滚动范围把视口退回第 4 行。
  f.buffer.viewportY = 4;
  f.frame();
  assert.equal(f.buffer.viewportY, 15);
  f.refit.dispose();
});

test("阅读历史时调整尺寸不会被拉到底部", () => {
  const f = refitFixture(1);
  f.refit.refit(); f.render(); f.frame();
  assert.equal(f.buffer.viewportY, 1);
  f.refit.dispose();
});

test("主动滚动和卸载会取消待恢复的底部跟随", () => {
  for (const cancel of ["cancelFollow", "dispose"]) {
    const f = refitFixture();
    f.refit.refit(); f.render();
    f.buffer.viewportY = 2;
    f.refit[cancel](); f.frame();
    assert.equal(f.buffer.viewportY, 2);
    f.refit.dispose();
  }
});

test("terminal errors preserve server diagnostics and explain non-JSON responses", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch");
  for (const body of [null, "<html>Server error</html>", "null"]) {
    fetch.mock.mockImplementation(async () => new Response(body, { status: 500 }));
    await assert.rejects(terminalRequest("/api/terminal"), /HTTP 500.*pi-web server log/);
  }
  fetch.mock.mockImplementation(async () => Response.json({ error: "Native module missing; run npm rebuild node-pty" }, { status: 500 }));
  await assert.rejects(terminalRequest("/api/terminal"), /Native module missing; run npm rebuild node-pty/);
});

test("a delayed input request cannot be overtaken by typing or resize", async (t) => {
  const received = [];
  let finishFirst;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    received.push(JSON.parse(options.body));
    if (received.length === 1) await new Promise((resolve) => { finishFirst = resolve; });
    return Response.json({ success: true });
  });
  const writer = createTerminalWriter("id", assert.fail);
  writer.write("a");
  writer.resize(100, 30);
  writer.write("b\r");
  await setImmediate();
  assert.equal(received.length, 1);
  finishFirst();
  await setImmediate();
  assert.deepEqual(received, [
    { type: "input", data: "a" },
    { type: "resize", cols: 100, rows: 30 },
    { type: "input", data: "b\r" },
  ]);
  await writer.stop();
});

test("large Unicode pastes preserve characters while bounding input requests", async (t) => {
  const chunks = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    chunks.push(JSON.parse(options.body).data);
    return Response.json({ success: true });
  });
  const writer = createTerminalWriter("id", assert.fail);
  const text = "a".repeat(32767) + "\u{1f600}".repeat(40000);
  writer.write(text);
  await setImmediate();
  assert.equal(chunks.join(""), text);
  assert.ok(chunks.every((chunk) => chunk.length <= 65536 && chunk.isWellFormed()));
  await writer.stop();
});

test("typing during a slow request is batched into the next ordered write", async (t) => {
  const received = [];
  let release;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    received.push(JSON.parse(options.body).data);
    if (received.length === 1) await new Promise((resolve) => { release = resolve; });
    return Response.json({ success: true });
  });
  const writer = createTerminalWriter("id", assert.fail);
  writer.write("first");
  await setImmediate();
  for (const character of "a long command\r") writer.write(character);
  assert.deepEqual(received, ["first"]);
  release();
  await setImmediate();
  assert.deepEqual(received, ["first", "a long command\r"]);
  await writer.stop();
});

test("failed or stopped delivery discards queued input without retrying commands", async (t) => {
  const errors = [];
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ error: "gone" }, { status: 404 }));
  const writer = createTerminalWriter("id", (error) => errors.push(error.message));
  writer.write("first");
  writer.write("second");
  await setImmediate();
  assert.deepEqual(errors, ["gone"]);
  assert.equal(fetch.mock.callCount(), 1);
  await writer.stop();
  writer.write("third");
  await setImmediate();
  assert.equal(fetch.mock.callCount(), 1);
});

const panelSource = await readFile(new URL("./TerminalPanel.tsx", import.meta.url), "utf8");

test("中文输入法通过 insertText 提交标点时保持 xterm 读屏模式关闭", () => {
  assert.match(panelSource, /screenReaderMode: false,/);
  assert.doesNotMatch(panelSource, /screenReaderMode: true/);
});

test("终端先取得连接额度再创建 PTY（排队超过无监听回收期限会丢进程）", () => {
  const waitIndex = panelSource.indexOf("const grantedNow = await waitForTerminalSlot();");
  const createIndex = panelSource.indexOf('await terminalRequest("/api/terminal", {');
  assert.ok(waitIndex >= 0, "必须先等待额度");
  assert.ok(createIndex > waitIndex, "创建 PTY 之前必须已经拿到额度");
  assert.match(panelSource, /ptyStarted = true;\n\s+connect\(\);/);
});

test("后台/离线恢复时作废旧许可，许可被收回要断开已有连接", () => {
  const pageHide = panelSource.slice(panelSource.indexOf("const pageHide = () => {"), panelSource.indexOf("const pageShow ="));
  assert.match(pageHide, /invalidateTerminalSlot\(\)/, "页面离开必须作废本地许可，恢复后等重新授予");
  const applyGrant = panelSource.slice(panelSource.indexOf("const applyGrant ="), panelSource.indexOf("const acquireTerminalSlot ="));
  assert.match(applyGrant, /granted >= 1/, "拿到额度才建连");
  assert.match(applyGrant, /detach\(\);\s*detach = null;\s*disconnect\(\)/, "许可被收回时必须退出共享流并停用输入");
});

test("等待额度必须可取消，离线恢复后能继续启动", () => {
  const waitBlock = panelSource.slice(panelSource.indexOf("const waitForTerminalSlot"), panelSource.indexOf("const invalidateTerminalSlot"));
  assert.match(waitBlock, /new Promise<boolean>/, "等待要能返回取消结果");
  assert.match(waitBlock, /slotWaiter = \{ settle: resolve \}/, "等待者必须被保存以便收敛");

  const invalidate = panelSource.slice(panelSource.indexOf("const invalidateTerminalSlot"), panelSource.indexOf("cancelSlotWaitRef.current"));
  assert.match(invalidate, /settleSlotWait\(false\)/, "作废许可时必须取消在途等待，而不是丢弃回调");

  const startup = panelSource.slice(panelSource.indexOf("while (!disposed && !exited && !startupAborted)"), panelSource.indexOf('if (restored || reconnectKey > 0)'));
  assert.match(startup, /await waitForTerminalSlot\(\)/, "启动必须等待额度");
  assert.match(startup, /await waitForResume\(\)/, "被取消后要等恢复事件继续，而不是永久卡住");
  assert.match(startup, /if \(disposed \|\| exited \|\| startupAborted\) return;/, "关闭/失效后不得继续启动");
});

test("已连接终端关闭后，迟到的恢复事件与额度回执都不得再建连", () => {
  const openStreamBlock = panelSource.slice(panelSource.indexOf("const openStream = () =>"), panelSource.indexOf("const closeStream"));
  assert.match(openStreamBlock, /startupAborted/, "openStream 必须受终止标志约束");
  const connectBlock = panelSource.slice(panelSource.indexOf("const connect = () =>"), panelSource.indexOf("startRef.current ="));
  assert.match(connectBlock, /startupAborted/, "connect 必须受终止标志约束（online/pageshow 都走它）");
  const grantBlock = panelSource.slice(panelSource.indexOf("const applyGrant ="), panelSource.indexOf("const acquireTerminalSlot ="));
  assert.match(grantBlock, /if \(startupAborted\) return;/, "关闭后不得再处理额度回执");
  // 终止标志必须早于回调声明，否则同步路径会踩 TDZ。
  assert.ok(
    panelSource.indexOf("let startupAborted = false;") < panelSource.indexOf("const applyGrant ="),
    "终止标志必须先声明",
  );
});

test("关闭时先关闭连接再归还额度（顺序反了会让预算低估真实连接）", () => {
  const cancelBlock = panelSource.slice(panelSource.indexOf("cancelSlotWaitRef.current = () =>"), panelSource.indexOf("let offset: number | undefined;"));
  const closeIndex = cancelBlock.indexOf("detach?.();");
  const releaseIndex = cancelBlock.indexOf("releaseTerminalSlot();");
  assert.ok(closeIndex >= 0 && releaseIndex > closeIndex, "必须先关连接，再归还额度");
  assert.match(cancelBlock, /detach = null;/, "本地订阅状态要一起清掉");
  assert.match(cancelBlock, /connected = false;/, "连接状态标记要复位");
  assert.match(cancelBlock, /terminal\.options\.disableStdin = true;/, "先停输入");
});

test("关闭必须终止启动流程（不是暂停），之后不得再创建 PTY", () => {
  const cancelBlock = panelSource.slice(panelSource.indexOf("cancelSlotWaitRef.current = () =>"), panelSource.indexOf("let offset: number | undefined;"));
  assert.match(cancelBlock, /startupAborted = true;/, "关闭必须把启动流程标记为终止");
  assert.match(cancelBlock, /settleSlotWait\(false\)/, "在途额度等待必须立刻结束");
  assert.match(cancelBlock, /cancelResumeWait\?\.\(\)/, "在途恢复等待必须立刻结束，否则关闭会被挂住");
  assert.match(panelSource, /if \(disposed \|\| exited \|\| startupAborted\) return;\n\s+ptyStarted = true;/, "终止后不得创建 PTY");
});

test("关闭面板先取消额度申请，再清理已创建的 PTY", () => {
  const closeEffect = panelSource.slice(panelSource.indexOf("if (!tab.closing) return;"), panelSource.indexOf("return () => { cancelled = true; }"));
  const cancelIndex = closeEffect.indexOf("cancelSlotWaitRef.current();");
  const awaitIndex = closeEffect.indexOf("await startRef.current;");
  assert.ok(cancelIndex >= 0 && awaitIndex > cancelIndex, "必须先取消在途等待，避免关闭被额度等待挂住");
  assert.match(closeEffect, /terminalRequest\(`\/api\/terminal/, "随后才做实际清理");
});

test("恢复连接在历史解析完成前不就绪，完成后键入和粘贴完整发送", async (t) => {
  const sent = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    sent.push(JSON.parse(options.body).data);
    return Response.json({ success: true });
  });
  let disabled = true;
  const gate = createTerminalReplayGate(() => { disabled = false; });
  const writer = createTerminalWriter("replay", assert.fail);
  gate.open(false);
  const parsed = gate.beginHistoryWrite();
  assert.equal(disabled, true, "连接建立不等于历史解析完成，输入必须仍处于禁用状态");
  assert.equal(gate.canSend(), false);
  if (gate.canSend()) writer.write("设备查询回答");
  parsed();
  assert.equal(disabled, false);
  assert.equal(gate.canSend(), true);
  writer.write("echo 键入完整内容\r");
  writer.write("粘贴的完整内容\r");
  await setImmediate();
  await writer.stop();
  assert.equal(sent.join(""), "echo 键入完整内容\r粘贴的完整内容\r");
});

test("新建 shell 可以回答启动查询，重连的空历史也能恢复就绪", () => {
  let ready = 0;
  const gate = createTerminalReplayGate(() => { ready++; });
  gate.open(true);
  assert.equal(gate.canSend(), true);
  assert.equal(ready, 1);
  gate.disconnect();
  gate.open(false);
  assert.equal(gate.canSend(), false);
  gate.historyEmpty();
  assert.equal(gate.canSend(), true);
  assert.equal(ready, 2);
});

test("旧连接迟到的解析回调不能提前解锁新连接，断开后也不能重新就绪", () => {
  let ready = 0;
  const gate = createTerminalReplayGate(() => { ready++; });
  gate.open(false);
  const oldParsed = gate.beginHistoryWrite();
  gate.disconnect();
  gate.open(false);
  oldParsed();
  assert.equal(gate.canSend(), false);
  assert.equal(ready, 0);
  const currentParsed = gate.beginHistoryWrite();
  currentParsed();
  currentParsed();
  assert.equal(gate.canSend(), true);
  assert.equal(ready, 1);
  gate.disconnect();
  gate.open(false);
  const disconnectedParsed = gate.beginHistoryWrite();
  gate.disconnect();
  disconnectedParsed();
  assert.equal(gate.canSend(), false);
  assert.equal(ready, 1);
});
