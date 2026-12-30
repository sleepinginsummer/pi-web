import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { newContext } from "./browser-context.mjs";
import { createJiti } from "jiti";

const { createTerminalReplayGate } = await createJiti(import.meta.url).import("../lib/terminal-client.ts");

test("真实 xterm 在回放完成前禁用输入，就绪后完整接收键入和粘贴", async () => {
  const channel = process.env.E2E_BROWSER_CHANNEL?.trim();
  const browser = await chromium.launch(channel ? { channel } : {});
  try {
    const context = await newContext(browser);
    const page = await context.newPage();
    await page.setContent('<div id="terminal" style="width:600px;height:300px"></div>');
    await page.addStyleTag({ path: fileURLToPath(new URL("../node_modules/@xterm/xterm/css/xterm.css", import.meta.url)) });
    await page.addScriptTag({ path: fileURLToPath(new URL("../node_modules/@xterm/xterm/lib/xterm.js", import.meta.url)) });
    await page.evaluate((gateSource) => {
      const createGate = new Function(`return (${gateSource})`)();
      const terminal = new window.Terminal({ disableStdin: true });
      terminal.open(document.querySelector("#terminal"));
      const sent = [];
      let ready = false;
      const gate = createGate(() => {
        ready = true;
        terminal.options.disableStdin = false;
        terminal.focus();
      });
      terminal.onData((data) => { if (gate.canSend()) sent.push(data); });
      gate.open(false);
      const parsed = gate.beginHistoryWrite();
      window.replay = { terminal, gate, sent, ready: () => ready, finish: parsed };
      // 延迟完成通知，检查历史中的设备查询不会回写 shell。
      terminal.write("\x1b[>c", () => { window.replay.parsed = true; });
    }, createTerminalReplayGate.toString());
    await page.waitForFunction(() => window.replay.parsed);
    assert.deepEqual(await page.evaluate(() => ({
      ready: window.replay.ready(), disabled: window.replay.terminal.options.disableStdin,
      canSend: window.replay.gate.canSend(), sent: window.replay.sent,
    })), { ready: false, disabled: true, canSend: false, sent: [] });
    await page.evaluate(() => window.replay.finish());
    await page.keyboard.type("echo typed");
    await page.keyboard.press("Enter");
    await page.evaluate(() => window.replay.terminal.paste("pasted input"));
    assert.equal(await page.evaluate(() => window.replay.sent.join("")), "echo typed\rpasted input");
    // 新建 shell 的启动查询仍须得到回答。
    await page.evaluate(() => {
      window.replay.sent.length = 0;
      window.replay.gate.open(true);
      window.replay.terminal.write("\x1b[>c");
    });
    await page.waitForFunction(() => window.replay.sent.length > 0);
    assert.match(await page.evaluate(() => window.replay.sent.join("")), /^\x1b\[>.*c$/);
  } finally {
    await browser.close();
  }
});
