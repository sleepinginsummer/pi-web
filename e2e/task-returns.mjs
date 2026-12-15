import assert from "node:assert/strict";
import { join } from "node:path";

/** 真实 JSONL 结构：包含有回复的命令、失败命令、review 回复以及没有后续回复的独立报告。 */
export function taskReturnFixture(timestamp) {
  const entries = [];
  let parentId = null;
  const append = (entry) => {
    const item = { ...entry, id: `task-${entries.length}`, parentId, timestamp };
    parentId = item.id;
    entries.push(item);
  };
  const reply = (text) => append({ type: "message", message: {
    role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: Date.parse(timestamp),
    provider: "test", model: "test-model", api: "openai-completions",
    usage: { input: 1234, output: 55, cacheRead: 0, cacheWrite: 0, totalTokens: 1289, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  } });
  const command = (id, label, exitCode) => append({
    type: "custom_message", customType: "pi-web:background-command", display: true,
    content: `Background command [${id}] "${label}" exited with code ${exitCode} after 4m22s\n$ echo ${label}\n\nE2E command output ${id}`,
    details: { commandId: id, label, kind: "exit", status: exitCode === 0 ? "exited" : "failed", exitCode, durationMs: 262000, endedAt: Date.parse(timestamp) },
  });
  const review = (text) => append({ type: "custom_message", customType: "session-review-report", display: true, content: text, details: { continueDialogue: true } });
  append({ type: "message", message: { role: "user", content: "E2E task return question" } });
  reply("E2E original answer stays visible");
  command("c1", "E2E successful background command", 0);
  reply("E2E background answer stays outside the fold");
  command("c2", "E2E failed background command", 1);
  reply("E2E failed command answer");
  review("E2E review report body");
  reply("E2E review response body");
  review("E2E latest standalone review report");
  return entries;
}

export async function checkTaskReturns(page, { base, sessionId, artifacts }) {
  await page.goto(`${base}/?session=${sessionId}`, { waitUntil: "domcontentloaded" });
  await page.getByText("E2E original answer stays visible", { exact: true }).waitFor();
  const summary = page.locator(".task-return-run-summary");
  await summary.waitFor();
  assert.match(await summary.innerText(), /3/);
  assert.equal(await summary.locator(".failed").count(), 1);
  assert.equal(await page.locator(".task-return-row").count(), 1, "只留最新的独立 review 报告");
  assert.equal(await page.getByText("E2E latest standalone review report", { exact: true }).count(), 0);
  // 汇总收起时更早的任务回合根本没挂载，回复自然也看不到。
  assert.equal(await page.getByText("E2E background answer stays outside the fold", { exact: true }).count(), 0);
  assert.match(await page.locator(".task-return-row").innerText(), /review/);

  await page.locator(".task-return-row").click();
  await page.getByText("E2E latest standalone review report", { exact: true }).waitFor();
  await page.locator(".task-return-row").click();
  await page.getByText("E2E latest standalone review report", { exact: true }).waitFor({ state: "detached" });

  await summary.click();
  assert.equal(await page.locator(".task-return-row").count(), 4, "展开后没有重复的旧任务");
  const command = page.locator(".task-return-row").filter({ hasText: "E2E successful background command" });
  const outcome = command.locator(".task-return-outcome");
  assert.match(await outcome.innerText(), /4m 22s/);
  assert.match(await outcome.innerText(), /\d{2}:\d{2}/);
  assert.doesNotMatch(await command.innerText(), /✓/);
  const failed = page.locator(".task-return-row").filter({ hasText: "E2E failed background command" });
  assert.match(await failed.locator(".task-return-outcome").innerText(), /✗/);
  // 任务行折叠时，本轮最后那条回复就露在外面：不用点开「后台 bash」才看得到结论。
  await page.getByText("E2E background answer stays outside the fold", { exact: true }).waitFor();
  assert.equal(await page.getByText("E2E background answer stays outside the fold", { exact: true }).count(), 1);
  await command.click();
  assert.equal(await page.getByText("E2E background answer stays outside the fold", { exact: true }).count(), 1, "展开后回复不得重复");
  await command.click();
  assert.equal(await page.getByText("E2E background answer stays outside the fold", { exact: true }).count(), 1, "再次收起后回复仍留在外面");

  // 常驻的回复时间不能跟 token 数字一起透明，触屏无需 hover 也可阅读。
  const answer = page.locator('[data-message-role="assistant"]').filter({ hasText: "E2E original answer stays visible" });
  const footerTime = answer.locator(".message-time");
  assert.equal(await footerTime.count(), 1);
  assert.equal(await footerTime.evaluate((node) => getComputedStyle(node).opacity), "1");
  await page.mouse.move(0, 0);
  if (await page.evaluate(() => matchMedia("(hover: hover)").matches)) {
    await page.waitForFunction(() => [...document.querySelectorAll(".usage-numbers")].some((node) => getComputedStyle(node).opacity === "0"));
    await answer.hover();
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".assistant-message:hover .usage-numbers")).opacity === "1");
  }
  const width = page.viewportSize().width;
  for (const box of await page.locator(".task-return-row").evaluateAll((rows) => rows.map((row) => ({ left: row.getBoundingClientRect().left, right: row.getBoundingClientRect().right, scroll: row.scrollWidth, client: row.clientWidth })))) {
    assert.ok(box.left >= 0 && box.right <= width + 1 && box.scroll <= box.client + 1, `任务条不得超出 ${width}px 视口`);
  }
  await summary.click();
  await page.locator('.task-return-run-summary[aria-expanded="false"]').waitFor();
  assert.equal(await page.locator(".task-return-row").count(), 1);
  await page.screenshot({ path: join(artifacts, `task-returns-${width}.png`) });
  console.log(`PASS: task returns, trailing reply outside the fold, timestamps and usage footer (${width}px)`);
}

/** 回归夹具：旧任务有可恢复的长回复，最新任务后跟随一条用户手动命令。 */
export function taskReturnRegressionFixture(timestamp) {
  const entries = taskReturnFixture(timestamp);
  entries[0].message.content = "E2E task restoration and manual command";
  entries[3].message.content = [{ type: "text", text: Array.from({ length: 70 }, (_, i) => `E2E restored task paragraph ${i}`).join("\n\n") }];
  const append = (entry) => entries.push({ ...entry, id: `regression-${entries.length}`, parentId: entries.at(-1).id, timestamp });
  append({ type: "message", message: { ...entries[1].message, content: [{ type: "text", text: "E2E task finished before manual command" }] } });
  append({ type: "message", message: { role: "bashExecution", command: "echo E2E manual task boundary", output: "manual result", exitCode: 0, timestamp: Date.parse(timestamp) } });
  append({ type: "message", message: { role: "user", content: "E2E next user turn" } });
  append({ type: "message", message: { ...entries[1].message, content: [{ type: "text", text: "E2E next user answer" }] } });
  // 同一条长命令多次 check-in 后失败，期间回复不能被算作成功任务。
  for (let index = 1; index <= 2; index++) {
    append({ type: "custom_message", customType: "pi-web:background-command", display: true,
      content: '⏳ Background command [long] "E2E long command" running for 2m00s',
      details: { commandId: "long", kind: "check-in", status: "running", label: "E2E long command" } });
    append({ type: "message", message: { ...entries[1].message, content: [{ type: "text", text: `E2E check-in reply ${index} stays visible` }] } });
  }
  append({ type: "custom_message", customType: "pi-web:background-command", display: true,
    content: '❌ Background command [long] "E2E long command" exited with code 1 after 5m00s',
    details: { commandId: "long", kind: "exit", status: "failed", exitCode: 1, label: "E2E long command" } });
  append({ type: "message", message: { ...entries[1].message, content: [{ type: "text", text: "E2E long command final reply" }] } });
  append({ type: "custom_message", customType: "e2e:notice", display: true, content: "E2E non-task extension notice stays visible" });
  return entries;
}

export async function checkTaskReturnRegressions(page, { base, sessionId, otherSessionId }) {
  await page.goto(`${base}/?session=${sessionId}`, { waitUntil: "domcontentloaded" });
  await page.getByText("E2E next user answer", { exact: true }).waitFor();
  await page.getByRole("button", { name: /bash.*echo E2E manual task boundary/ }).waitFor({ state: "visible" });
  assert.equal(await page.getByText("E2E task finished before manual command", { exact: true }).count(), 1, "含手动命令的任务组不再整轮折叠");
  assert.equal(await page.getByText("E2E check-in reply 1 stays visible", { exact: true }).count(), 1);
  assert.equal(await page.getByText("E2E check-in reply 2 stays visible", { exact: true }).count(), 1);
  assert.equal(await page.getByText("E2E non-task extension notice stays visible", { exact: true }).count(), 1);
  assert.equal(await page.locator(".task-return-run-summary").count(), 1, "check-in 不得新增带成功数的任务汇总");
  console.log(`PASS: running check-ins excluded from summaries and visible extension notice preserved (${page.viewportSize().width}px)`);

  await page.locator(".task-return-run-summary").click();
  await page.locator(".task-return-row").filter({ hasText: "E2E successful background command" }).click();
  const paragraph = page.getByText("E2E restored task paragraph 30", { exact: true });
  await paragraph.waitFor();
  await paragraph.evaluate((node) => node.scrollIntoView({ block: "start", behavior: "instant" }));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const top = await paragraph.evaluate((node) => node.getBoundingClientRect().top);
  const switchTo = async (id) => {
    const sidebar = page.getByRole("button", { name: /^(Show sidebar|显示侧栏|展开侧栏)$/ });
    if (await sidebar.isVisible()) await sidebar.click();
    await page.locator(`[data-session-row][data-session-id="${id}"]`).first().click();
    await page.waitForURL((url) => url.searchParams.get("session") === id);
  };
  await switchTo(otherSessionId);
  await page.getByText("E2E task return question", { exact: true }).last().waitFor({ state: "visible" });
  await switchTo(sessionId);
  await paragraph.waitFor({ state: "visible" });
  const restoredTop = await paragraph.evaluate((node) => node.getBoundingClientRect().top);
  assert.ok(Math.abs(restoredTop - top) <= 8, `任务回复阅读位置未恢复：${top} -> ${restoredTop}`);
  assert.equal(await page.locator(".task-return-run-summary").getAttribute("aria-expanded"), "true");
  console.log(`PASS: task reply reading position and manual command boundary (${page.viewportSize().width}px)`);
}
