import assert from "node:assert/strict";
import { join } from "node:path";

export const extensionSource = `export default function (pi) {
  pi.registerCommand("e2e-dialog", {
    handler: async (mode, ctx) => {
      let result;
      if (mode === "timeout") {
        await ctx.ui.select("E2E timeout", ["Wait"], { timeout: 4000 });
        result = await ctx.ui.input("E2E after timeout");
      } else if (mode === "select") {
        result = await ctx.ui.select("E2E select", Array.from({ length: 30 }, (_, i) => "Option " + (i + 1)));
      } else if (mode === "custom") {
        // 按 rpiv-ask-user-question 的 RPC 协议：最后一项是 "Type something." sentinel，
        // 选中它之后由宿主补一次 input（pi-web 会把它刚收到的正文直接回送）。
        const options = ["1. Alpha — first", "2. Beta — second", "3. Type something."];
        const chosen = await ctx.ui.select("E2E custom", options);
        result = chosen === options[2] ? await ctx.ui.input("E2E custom answered:", "") : chosen;
      } else if (mode === "prose" || mode === "prose-again") {
        result = await ctx.ui.confirm("E2E prose", "A long sentence that wraps. ".repeat(60));
      } else if (mode === "code") {
        result = await ctx.ui.confirm("E2E code", "Run this?\\n\\n\`\`\`sql\\n" + "CREATE TABLE t (" + Array.from({ length: 2 }, (_, i) => "column_" + i + " VARCHAR(255) NOT NULL").join(", ") + ");\\n\`\`\`");
      } else if (mode === "huge") {
        result = await ctx.ui.confirm("E2E huge", "\`\`\`sql\\n" + "SELECT " + "column_name, ".repeat(80) + "1;\\n\`\`\`");
      } else if (mode === "editor-text") {
        ctx.ui.setEditorText("E2E stale");
        ctx.ui.setEditorText("E2E replaced");
        await ctx.ui.confirm("E2E editor-text", "Replaced");
        ctx.ui.setEditorText("");
        await ctx.ui.confirm("E2E editor-text cleared", "Cleared");
        ctx.ui.pasteToEditor("E2E one");
        ctx.ui.pasteToEditor(" two");
        result = await ctx.ui.confirm("E2E editor-text pasted", "Pasted");
        ctx.ui.pasteToEditor("");
      } else if (mode === "panel") {
        result = await ctx.ui.custom((tui, theme, keybindings, done) => ({
          render: (width) => ["E2E panel", "x".repeat(width)],
          handleInput: (data) => { if (data === "\\x03") done("closed"); },
          invalidate() {},
        }), { overlay: true, overlayOptions: { width: 140 } });
      } else {
        result = await ctx.ui[mode]("E2E " + mode, "Details");
      }
      ctx.ui.notify("E2E " + mode + " result: " + String(result));
    },
  });
}`;

export async function checkExtensionDialogs(page, artifacts, width) {
  const commands = [];
  const onRequest = (request) => {
    if (request.method() === "POST" && /\/api\/agent\/[^/]+$/.test(new URL(request.url()).pathname)) {
      commands.push(request.postDataJSON());
    }
  };
  page.on("request", onRequest);
  const start = async (mode) => {
    await page.mouse.move(0, 0);
    await page.locator("[data-minimap-preview-box]").waitFor({ state: "hidden" });
    const input = page.locator("textarea").last();
    await input.fill(`/e2e-dialog ${mode}`);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: `E2E ${mode}`, exact: true });
    await dialog.waitFor();
    return dialog;
  };
  const finish = async (mode, result) => {
    await page.getByText(`E2E ${mode} result: ${result}`, { exact: true }).waitFor();
    await page.getByRole("button", { name: "Stop agent", exact: true }).waitFor({ state: "hidden" });
  };

  try {
    const select = await start("select");
    await page.waitForFunction(() => document.activeElement?.textContent === "Option 1");
    for (const [key, expected] of [["ArrowUp", "Option 30"], ["ArrowDown", "Option 1"], ["ArrowRight", "Option 2"], ["ArrowLeft", "Option 1"], ["End", "Option 30"], ["Home", "Option 1"], ["End", "Option 30"]]) {
      await page.keyboard.press(key);
      assert.equal(await page.locator(":focus").textContent(), expected);
    }
    assert.ok(await page.locator(":focus").evaluate(element => {
      const bounds = element.getBoundingClientRect();
      const container = element.parentElement.parentElement.getBoundingClientRect();
      return bounds.top >= container.top && bounds.bottom <= container.bottom;
    }), "Keyboard selection must scroll into view");
    await page.screenshot({ path: join(artifacts, `extension-select-${width}.png`) });
    await page.keyboard.press("Enter");
    await select.waitFor({ state: "hidden" });
    await finish("select", "Option 30");

    for (const mode of ["select", "confirm", "input", "editor"]) {
      const dialog = await start(mode);
      assert.ok(await page.locator(":focus").evaluate(element => element.closest('[role="dialog"]')));
      if (mode === "input" || mode === "editor") {
        await dialog.getByRole("textbox").fill("Preserved draft");
        await dialog.getByRole("button", { name: "Collapse question", exact: true }).click({ force: true });
        await page.getByRole("button", { name: new RegExp(`Awaiting response.*E2E ${mode}`) }).evaluate((button) => button.click());
        assert.equal(await dialog.getByRole("textbox").inputValue(), "Preserved draft");
      }
      if (mode === "input" || mode === "editor") await dialog.getByRole("button", { name: "Cancel", exact: true }).focus();
      const before = commands.length;
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await finish(mode, mode === "confirm" ? "false" : "undefined");
      assert.equal(commands.slice(before).filter(command => command.type === "extension_ui_response").length, 1);
      assert.equal(commands.slice(before).some(command => command.type === "abort"), false, "Dialog Esc must not abort the agent");
    }

    const timed = await start("timeout");
    const countdown = timed.getByText(/expires in \ds/);
    await countdown.waitFor();
    const initialCountdown = await countdown.innerText();
    // 页面上不止一个 role="dialog"（例如「开启完成任务通知」的提示），按文本找带倒计时的那个。
    await page.waitForFunction(initial => {
      const text = Array.from(document.querySelectorAll('[role="dialog"]'))
        .map((element) => element.textContent ?? "")
        .find((value) => value.includes("expires in"));
      return Boolean(text) && !text.includes(initial);
    }, initialCountdown);
    const before = commands.length;
    await timed.getByRole("button", { name: "Collapse question", exact: true }).click({ force: true });
    await page.getByRole("button", { name: /Awaiting response.*E2E timeout.*expires in/ }).waitFor();
    const afterTimeout = page.getByRole("dialog", { name: "E2E after timeout", exact: true });
    await afterTimeout.waitFor();
    assert.equal(commands.slice(before).some(command => command.type === "extension_ui_response"), false, "Only the server closes expired requests");
    assert.equal(await afterTimeout.getByText(/expires in/).count(), 0);
    await afterTimeout.getByRole("textbox").fill("Still answerable");
    await page.keyboard.press("Enter");
    await finish("timeout", "Still answerable");

    // setEditorText() replaces the draft (the last call wins, "" clears it), as pi's
    // editor setText() does; pasteToEditor() inserts at the caret, and "" inserts nothing.
    const composer = page.locator("textarea").last();
    const editorText = await start("editor-text");
    assert.equal(await composer.inputValue(), "E2E replaced", "setEditorText replaces the draft");
    await editorText.getByRole("button", { name: "Cancel", exact: true }).click();
    const cleared = page.getByRole("dialog", { name: "E2E editor-text cleared", exact: true });
    await cleared.waitFor();
    assert.equal(await composer.inputValue(), "", "An empty setEditorText clears the draft");
    await cleared.getByRole("button", { name: "Cancel", exact: true }).click();
    const pasted = page.getByRole("dialog", { name: "E2E editor-text pasted", exact: true });
    await pasted.waitFor();
    assert.equal(await composer.inputValue(), "E2E one two", "pasteToEditor inserts at the caret");
    await composer.evaluate((textarea) => textarea.setSelectionRange(0, 3));
    await pasted.getByRole("button", { name: "Cancel", exact: true }).click();
    await finish("editor-text", "false");
    assert.equal(await composer.inputValue(), "E2E one two", "An empty pasteToEditor leaves a selection in place");
    await composer.fill("");

    // 首屏加载结束时 ask 浮层会从加载态搬到正常态的另一棵树（重新挂载一次）。正在输入的内容、
    // 焦点和收起状态都不能跟着没掉。用一条显式的闸门把 /context 按住，确定地停在加载态。
    const CONTEXT_ROUTE = "**/api/sessions/**/context**";
    const holdContext = async () => {
      let release = () => {};
      const gate = new Promise((resolve) => { release = resolve; });
      const handler = async (route) => {
        await gate;
        // 收尾时这条请求可能已经被处理过：继续失败不该冒成未捕获异常。
        await route.continue().catch(() => {});
      };
      await page.route(CONTEXT_ROUTE, handler);
      return {
        release,
        async done() {
          release();
          await page.unroute(CONTEXT_ROUTE, handler).catch(() => {});
        },
      };
    };
    const loadingText = page.getByText("Loading session", { exact: false });

    // ① 加载态里输入 → 首屏落地后正文、焦点、光标都在，可以接着打。
    await start("custom");
    let hold = await holdContext();
    try {
      await page.reload({ waitUntil: "commit" });
      const dialog = page.getByRole("dialog", { name: "E2E custom", exact: true });
      await dialog.waitFor();
      await loadingText.first().waitFor();
      const typed = dialog.getByRole("textbox");
      await typed.fill("E2E half");
      await typed.press("End");
      assert.ok(await loadingText.first().isVisible(), "输入时页面必须还在加载态");
      hold.release();
      // 首屏落地：正常分支的输入框出现，浮层换了挂载位置。
      await page.locator("textarea").last().waitFor();
      const landed = page.getByRole("dialog", { name: "E2E custom", exact: true }).getByRole("textbox");
      assert.equal(await landed.inputValue(), "E2E half", "加载态里输入的自定义答案必须保留");
      assert.ok(
        await landed.evaluate((element) => element === document.activeElement),
        "首屏落地后焦点要回到刚才那个输入框",
      );
      await page.keyboard.type(" typed");
      assert.equal(await landed.inputValue(), "E2E half typed", "落地后应当能接着往下打");
      await landed.press("Enter");
      await finish("custom", "E2E half typed");
    } finally {
      await hold.done();
    }

    // ② 加载态里收起 → 首屏落地后仍然收起，不是又弹开。
    await start("custom");
    hold = await holdContext();
    try {
      await page.reload({ waitUntil: "commit" });
      const dialog = page.getByRole("dialog", { name: "E2E custom", exact: true });
      await dialog.waitFor();
      await loadingText.first().waitFor();
      await dialog.getByRole("button", { name: "Collapse question", exact: true }).click({ force: true });
      const collapsedBar = page.getByRole("button", { name: /Awaiting response.*E2E custom/ });
      await collapsedBar.waitFor();
      hold.release();
      await page.locator("textarea").last().waitFor();
      assert.ok(await collapsedBar.isVisible(), "首屏落地后问卷应保持收起");
      assert.equal(
        await page.getByRole("dialog", { name: "E2E custom", exact: true }).isVisible(),
        false,
        "收起状态下卡片本体不该显示",
      );
      // 展开后换个答案收尾，确认收起没有把这条请求弄丢。
      await collapsedBar.click();
      const reopened = page.getByRole("dialog", { name: "E2E custom", exact: true });
      await reopened.waitFor();
      // 选项行是 role=button + inert 的 Markdown 容器，accessible name 不可靠：按属性点。
      await reopened.locator('[data-ask-option="2. Beta — second"]').click();
      await finish("custom", "2. Beta — second");
    } finally {
      await hold.done();
    }

    console.log(`PASS: ${width}px extension keyboard navigation, cancel, draft preservation, server expiry, editor text, the ask draft, and its collapsed state across a slow first paint`);
  } finally {
    page.off("request", onRequest);
  }
}

/** The dialog's width once its content has stopped asking for more room. */
async function settledWidth(page, dialog) {
  return dialog.evaluate(element => new Promise(resolve => {
    let last = -1;
    let steady = 0;
    const check = () => {
      const width = element.getBoundingClientRect().width;
      steady = width === last ? steady + 1 : 0;
      last = width;
      if (steady >= 5) resolve(width);
      else requestAnimationFrame(check);
    };
    check();
  }));
}
function scrollsSideways(dialog) {
  return dialog.evaluate(element => [...element.querySelectorAll("pre, .markdown-table-wrap")]
    .some(block => block.scrollWidth - block.clientWidth > 1));
}

/** 卡片所在的浮层内容宽度：卡片本身按它铺满。 */
function columnWidth(dialog) {
  return dialog.evaluate(element => element.parentElement.getBoundingClientRect().width);
}

/**
 * 扩展请求卡和 ask 问卷同宽：贴在输入框上方、正好是输入框那一列（手机上是可用宽度）。
 * 正文里的代码围栏按卡片宽度换行，不再由宿主测量后把卡片撑宽，也不再提供放大按钮；
 * 终端式面板例外，扩展按自己量好的列数排版，允许比输入框更宽，但仍不越过聊天区。
 */
export async function checkExtensionDialogSizing(page, width) {
  const start = async (mode, name = `E2E ${mode}`) => {
    await page.mouse.move(0, 0);
    await page.locator("[data-minimap-preview-box]").waitFor({ state: "hidden" });
    await page.locator("textarea").last().fill(`/e2e-dialog ${mode}`);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    // 不按标题取的时候（custom panel）要排掉通知权限提示：它同样是 role="dialog"，
    // 混进来会让后续的宽度测量命中两个元素。
    const dialog = name === null
      ? page.locator('[role="dialog"]:not([aria-labelledby="completion-notification-title"])')
      : page.getByRole("dialog", { name, exact: true });
    await dialog.waitFor();
    return dialog;
  };
  const close = async (dialog, mode, result) => {
    await dialog.getByRole("button", { name: mode === "panel" ? "Close" : "Cancel", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    // 通知架会同时保留同一文案的通知（prose 在这里被关闭两次），只断言结果通知已出现，
    // 取最新一条避免 Playwright strict 模式因重复文本失败。
    await page.getByText(`E2E ${mode} result: ${result}`, { exact: true }).last().waitFor();
    await page.getByRole("button", { name: "Stop agent", exact: true }).waitFor({ state: "hidden" });
  };

  const prose = await start("prose");
  const proseWidth = await settledWidth(page, prose);
  const column = await columnWidth(prose);
  assert.ok(Math.abs(proseWidth - column) <= 1, `The card fills the composer column, got ${proseWidth}px of ${column}px`);
  assert.equal(await prose.getByRole("button", { name: "Maximize", exact: true }).count(), 0, "The card has no maximize button");
  await close(prose, "prose", "false");

  // 代码围栏跟着卡片换行，不横向滚动，也不会把卡片撑宽。
  const code = await start("code");
  assert.ok(Math.abs((await settledWidth(page, code)) - proseWidth) <= 1, "A code block does not resize the card");
  assert.equal(await scrollsSideways(code), false, "Code wraps inside the card");
  await close(code, "code", "false");

  // 下一条请求从同样的宽度开始，不继承上一条的任何尺寸。
  const again = await start("prose-again", "E2E prose");
  assert.ok(Math.abs((await settledWidth(page, again)) - proseWidth) <= 1, "A later card starts at the same width");
  await close(again, "prose-again", "false");

  const huge = await start("huge");
  assert.ok(Math.abs((await settledWidth(page, huge)) - proseWidth) <= 1, "Content wider than the card wraps instead of widening it");
  assert.equal(await scrollsSideways(huge), false, "Code wider than the card wraps instead of scrolling sideways");
  await close(huge, "huge", "false");

  // 终端式面板：允许比输入框宽（上限 1120px），但仍待在聊天区里。
  const panel = await start("panel", null);
  const panelWidth = await settledWidth(page, panel);
  const panelColumn = await columnWidth(panel);
  assert.ok(panelWidth <= panelColumn + 1, "The panel stays inside the chat region");
  assert.ok(panelWidth >= Math.min(proseWidth, panelColumn) - 1, "The panel is never narrower than the composer column");
  await close(panel, "panel", "closed");

  console.log(`PASS: ${width}px extension cards follow the composer column (card ${Math.round(proseWidth)}px, panel ${Math.round(panelWidth)}px of ${Math.round(panelColumn)}px)`);
}
