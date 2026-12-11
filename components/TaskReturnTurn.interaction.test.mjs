import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
import { JSDOM } from "jsdom";
import { createJiti } from "jiti";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
for (const name of ["window", "document", "navigator", "HTMLElement", "Node"]) {
  Object.defineProperty(globalThis, name, { configurable: true, value: name === "window" ? dom.window : name === "document" ? dom.window.document : dom.window[name] });
}
const { cleanup, fireEvent, render, screen } = await import("@testing-library/react");
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { TaskReturnTurn, TaskReturnRun } = await jiti.import("./TaskReturnTurn.tsx");
const { TaskReturnRow } = await jiti.import("./TaskReturnRow.tsx");
const { MessageView } = await jiti.import("./MessageView.tsx");
const { taskReturnRevealToken } = await jiti.import("../lib/task-return.ts");
const { I18nContext } = await jiti.import("@/hooks/useI18n");
const { createEnglishTestProvider } = await import("./__fixtures__/i18n-provider.mjs");
const Provider = createEnglishTestProvider(I18nContext);
const h = React.createElement;
const t = (key, params) => `${key}:${JSON.stringify(params)}`;
afterEach(cleanup);

function turn(label, { revealToken, renderRest = () => h("p", null, `answer:${label}`) } = {}) {
  return h(TaskReturnTurn, {
    revealToken, renderRest,
    renderRow: (expanded, toggle) => h("button", { onClick: toggle, "aria-expanded": expanded }, label),
  });
}

test("任务回合默认不构造正文，点事件条展开，再点收起", () => {
  let built = 0;
  render(turn("review", { renderRest: () => { built++; return h("p", null, "report"); } }));
  assert.equal(built, 0);
  assert.equal(screen.queryByText("report"), null);
  fireEvent.click(screen.getByRole("button", { name: "review" }));
  assert.equal(screen.getByText("report").textContent, "report");
  assert.equal(screen.getByRole("button").getAttribute("aria-expanded"), "true");
  fireEvent.click(screen.getByRole("button"));
  assert.equal(screen.queryByText("report"), null);
});

test("定位可展开初次挂载或已经挂载的任务；定位完成后保留正文，也允许再次收起和定位", () => {
  const token = {};
  const view = render(turn("review", { revealToken: token }));
  assert.ok(screen.getByText("answer:review"));
  view.rerender(turn("review"));
  assert.ok(screen.getByText("answer:review"));
  fireEvent.click(screen.getByRole("button"));
  assert.equal(screen.queryByText("answer:review"), null);
  view.rerender(turn("review", { revealToken: {} }));
  assert.ok(screen.getByText("answer:review"));
  fireEvent.click(screen.getByRole("button"));
  assert.equal(screen.queryByText("answer:review"), null);
});

function run(props = {}) {
  return h(TaskReturnRun, {
    earlierCount: 2, failedCount: 1, t,
    renderEarlier: () => [h("div", { key: "old1" }, turn("old1")), h("div", { key: "old2" }, turn("old2"))],
    renderLatest: () => turn("latest"),
    ...props,
  });
}

test("连续任务只挂载最新一条；展开后每一条只出现一次，回复仍独立折叠", () => {
  render(run());
  assert.equal(screen.queryByRole("button", { name: "old1" }), null);
  assert.ok(screen.getByRole("button", { name: "latest" }));
  const summary = screen.getByRole("button", { name: /earlierTasks/ });
  assert.match(summary.textContent, /failedCount/);
  fireEvent.click(summary);
  for (const label of ["old1", "old2", "latest"]) assert.equal(screen.getAllByRole("button", { name: label }).length, 1);
  assert.equal(screen.queryByText("answer:old1"), null);
  fireEvent.click(screen.getByRole("button", { name: "old1" }));
  assert.ok(screen.getByText("answer:old1"));
  fireEvent.click(summary);
  assert.equal(screen.queryByText("answer:old1"), null);
});

test("搜索命中旧任务会同时展开任务串和对应回复，新任务到达时已展开的汇总不收回", () => {
  const view = render(run());
  const target = {};
  view.rerender(run({ revealToken: target, renderEarlier: () => turn("old1", { revealToken: target }) }));
  assert.ok(screen.getByText("answer:old1"));
  view.rerender(run({ earlierCount: 3 }));
  assert.equal(screen.getByRole("button", { name: /earlierTasks/ }).getAttribute("aria-expanded"), "true");
});

test("任务事件条显示具体类型、耗时与时间，失败标记放在行尾结果中", () => {
  const end = Date.now();
  const view = render(h(Provider, null, h(TaskReturnRow, { info: { kind: "command", state: "failed", name: "e2e", exitCode: 1, durationMs: 107_000, endedAt: end }, expanded: false, onToggle() {} })));
  const row = screen.getByRole("button");
  const result = row.querySelector(".task-return-outcome");
  assert.match(result.textContent, /✗.*failed.*exit code 1.*1m 47s/);
  assert.ok(result.textContent.includes(new Date(end).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })));
  assert.equal(row.querySelector(".task-return-name").textContent, "e2e");
  view.rerender(h(Provider, null, h(TaskReturnRow, { info: { kind: "review", state: "done", endedAt: end }, expanded: true, onToggle() {} })));
  assert.match(screen.getByRole("button").textContent, /review.*Code review.*returned/);
  assert.doesNotMatch(screen.getByRole("button").textContent, /✓|Other/);
});

test("任务条：成功绿色、失败红色、运行中黄色，停止和中断也标红", () => {
  const end = Date.now();
  const toneOf = (info) => {
    const view = render(h(Provider, null, h(TaskReturnRow, { info, expanded: false, onToggle() {} })));
    const row = screen.getByRole("button");
    const style = row.getAttribute("style") ?? "";
    const dot = row.querySelector(".task-return-icon").getAttribute("style") ?? "";
    view.unmount();
    return { style, dot };
  };
  const ok = toneOf({ kind: "command", state: "done", name: "e2e", exitCode: 0, endedAt: end });
  assert.match(ok.style, /border: 1px solid rgba\(34, ?197, ?94, ?0\.25\)/);
  assert.match(ok.style, /background: rgba\(34, ?197, ?94, ?0\.04\)/);
  assert.match(ok.dot, /#16a34a|rgb\(22, 163, 74\)/);
  const failed = toneOf({ kind: "command", state: "failed", name: "e2e", exitCode: 1, endedAt: end });
  assert.match(failed.style, /border: 1px solid rgba\(248, ?113, ?113, ?0\.45\)/);
  assert.match(failed.dot, /#f87171|rgb\(248, 113, 113\)/);
  const running = toneOf({ kind: "command", state: "running", name: "e2e", endedAt: end });
  assert.match(running.style, /border: 1px solid rgba\(245, ?158, ?11, ?0\.45\)/);
  assert.match(running.dot, /#f59e0b|rgb\(245, 158, 11\)/);
  for (const state of ["stopped", "interrupted"]) {
    assert.match(toneOf({ kind: "command", state }).dot, /#f87171|rgb\(248, 113, 113\)/);
  }
});

test("阅读恢复请求挂载较早任务串中的回复，恢复结束后允许手动收起", () => {
  const position = { anchorEntryId: "old-answer", anchorOffset: -100 };
  const ids = ["old-wake", "old-answer", "new-wake", "new-answer"];
  const targets = [{ entryId: position.anchorEntryId, token: position }];
  const view = render(run({
    revealToken: taskReturnRevealToken(ids, 0, 4, targets),
    renderEarlier: () => turn("old", { revealToken: taskReturnRevealToken(ids, 0, 2, targets) }),
  }));
  assert.ok(screen.getByText("answer:old"), "定位前外层与内层都已展开");
  view.rerender(run({ renderEarlier: () => turn("old") }));
  assert.ok(screen.getByText("answer:old"), "恢复完成清除请求不会再次藏起锚点");
  fireEvent.click(screen.getByRole("button", { name: "old" }));
  assert.equal(screen.queryByText("answer:old"), null);
});

test("不整轮折叠的任务正文收到定位 token 后展开，MessageView memo 不吞掉新请求", () => {
  const message = { role: "custom", customType: "session-review-report", display: true, content: "steered review output", timestamp: 123 };
  const draw = (taskReturnRevealToken) => h(Provider, null, h(MessageView, { message, taskReturnRevealToken }));
  const view = render(draw());
  assert.equal(screen.queryByText("steered review output"), null);
  const token = { entryId: "review-entry" };
  view.rerender(draw(token));
  assert.ok(screen.getByText("steered review output"));
  view.rerender(draw());
  assert.ok(screen.getByText("steered review output"));
  fireEvent.click(document.querySelector(".task-return-row"));
  assert.equal(screen.queryByText("steered review output"), null);
  view.rerender(draw({ entryId: "review-entry" }));
  assert.ok(screen.getByText("steered review output"), "同一消息的新一次搜索仍可重新展开");
});


test("同一条历史进度提醒收到最终结果时，MessageView 更新状态且保留原文", () => {
  const message = { role: "custom", customType: "pi-web:background-command", display: true, content: '⏳ Background command [ci] "CI" running for 5m00s', details: { commandId: "ci", status: "running" } };
  const draw = (taskReturnInfo) => h(Provider, null, h(MessageView, { message, taskReturnInfo }));
  const view = render(draw());
  assert.equal(document.querySelector(".task-return-row").dataset.taskReturnState, "running");
  view.rerender(draw({ kind: "command", name: "CI", state: "failed", exitCode: 1, durationMs: 424_372 }));
  assert.equal(document.querySelector(".task-return-row").dataset.taskReturnState, "failed");
  assert.match(document.querySelector(".task-return-outcome").textContent, /failed.*exit code 1.*7m 4s/);
  fireEvent.click(document.querySelector(".task-return-row"));
  assert.ok(screen.getByText(message.content), "展开仍保留当时的原始进度提醒");
});
