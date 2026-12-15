import assert from "node:assert/strict";

export async function checkComposerFocus(page, { base, sessionId }) {
  await page.goto(`${base}/?session=${sessionId}`, { waitUntil: "domcontentloaded" });
  const input = page.locator(".chat-input-textarea");
  await input.waitFor();
  // 桌面页面加载后光标应进入输入框，手机上不自动聚焦（#1978）。
  if (page.viewportSize().width > 640) {
    await page.waitForFunction(() => document.activeElement?.classList.contains("chat-input-textarea"));
  } else {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await input.evaluate(el => document.activeElement === el), false, "手机上的输入框加载时不应自动聚焦");
  }
  const agentUrl = `${base}/api/agent/${encodeURIComponent(sessionId)}`;
  let finishCompaction;
  const compactResult = new Promise(resolve => { finishCompaction = resolve; });
  // Hold only the compaction POST. The production slash-command handler and
  // composer still run; no model is called or session history changed.
  const intercept = async route => {
    const request = route.request();
    if (request.method() !== "POST" || request.postDataJSON()?.type !== "compact") {
      await route.continue();
      return;
    }
    await compactResult;
    await route.fulfill({ json: { success: true, data: { tokensBefore: 100 } } });
  };
  await page.route(agentUrl, intercept);
  try {
    await input.fill("/compact");
    const originalInput = await input.elementHandle();
    await Promise.all([
      page.waitForRequest(request => request.url() === agentUrl
        && request.method() === "POST" && request.postDataJSON()?.type === "compact"),
      // Ctrl+Enter submits on phones too, without changing their Enter setting.
      input.press("Control+Enter"),
    ]);
    await page.waitForFunction(() => {
      const input = document.querySelector(".chat-input-textarea");
      return input?.value === "" && !input.matches(":disabled");
    });
    assert.equal(await input.evaluate(el => document.activeElement === el), true,
      "/compact must leave the caret in the enabled composer");
    // keyboard.type, not locator.fill: filling would refocus and hide the bug.
    await page.keyboard.type("next prompt");
    assert.equal(await input.inputValue(), "next prompt");
    await input.evaluate(el => el.setSelectionRange(4, 4));
    const refreshed = page.waitForResponse(response =>
      new URL(response.url()).pathname === `/api/sessions/${encodeURIComponent(sessionId)}/context`);
    finishCompaction();
    await (await refreshed).finished();
    await page.getByRole("button", { name: "Stop compaction", exact: true }).waitFor({ state: "hidden" });
    await input.waitFor();
    assert.equal(await originalInput.evaluate(el => el.isConnected), true,
      "the history refresh must keep the original composer mounted");
    assert.equal(await input.evaluate(el => document.activeElement === el), true);
    assert.equal(await input.evaluate(el => el.selectionStart), 4);
    assert.equal(await input.inputValue(), "next prompt");
    await input.fill("");
    console.log("PASS: /compact keeps composer focus and accepts the next draft while compacting");
  } finally {
    finishCompaction();
    await page.unroute(agentUrl, intercept);
  }
}


// 快速按键（自动化或 Linux 听写）必须完整进入草稿。以前每次按键后的 effect 都设置状态，
// 普通优先级渲染在快速输入下迟迟得不到执行；累积约 50 次提交后 React 在下一次 onChange
// 抛出 "Maximum update depth exceeded"，那一次按键的字符就丢了，约每 80 次出现一次（#2039）。
export async function checkComposerFastTyping(page, { base, sessionId }) {
  await page.goto(`${base}/?session=${sessionId}`, { waitUntil: "domcontentloaded" });
  const input = page.locator(".chat-input-textarea");
  await input.waitFor();
  const errors = [];
  const onConsole = (event) => { if (/Maximum update depth/.test(event.text())) errors.push(event.text()); };
  page.on("console", onConsole);
  try {
    const text = "please load sales.csv and summarise revenue by region and month ".repeat(10);
    for (let round = 0; round < 3; round++) {
      await input.fill("");
      await input.focus();
      await page.keyboard.type(text);
      assert.equal(await input.inputValue(), text, "快速输入不能丢字符");
    }
    assert.deepEqual(errors, []);
    await input.fill("");
    console.log("PASS: fast typing reaches the composer without losing characters");
  } finally {
    page.off("console", onConsole);
  }
}
