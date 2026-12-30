import assert from "node:assert/strict";
import { openSidebarSettings } from "./sidebar-actions.mjs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { newContext } from "./browser-context.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const mode = process.env.E2E_SERVER_MODE || "dev";
const only = process.env.E2E_ONLY?.split(",").map((name) => name.trim());
assert.ok(!only || only.every((name) => name === "basic" || name === "touch-paste"), "E2E_ONLY expects basic, touch-paste, or both");
assert.ok(mode === "dev" || mode === "start", "E2E_SERVER_MODE must be dev or start");
assert.ok(mode !== "dev" || !existsSync(join(root, ".next/dev/lock")), "Run in a checkout without an active dev server");
const artifacts = mkdtempSync(join(tmpdir(), "pi-web-terminal-e2e-"));
console.log(`Artifacts: ${artifacts}`);
const agentDir = join(artifacts, "agent");
const workspace = join(artifacts, "workspace-a");
const otherWorkspace = join(artifacts, "workspace-b");
mkdirSync(join(agentDir, "sessions", "test"), { recursive: true });
mkdirSync(workspace);
mkdirSync(otherWorkspace);
writeFileSync(join(workspace, "note.txt"), "File viewer fixture\n");
const timestamp = "2026-09-05T00:00:00.000Z";
for (const [id, cwd, name] of [
  ["terminal-a1", workspace, "Terminal session one"],
  ["terminal-a2", workspace, "Terminal session two"],
  ["terminal-b1", otherWorkspace, "Other workspace session"],
]) {
  writeFileSync(join(agentDir, "sessions", "test", `${id}.jsonl`), [
    { type: "session", version: 3, id, timestamp, cwd },
    { type: "session_info", id: "name", parentId: null, timestamp, name },
    { type: "message", id: "message", parentId: "name", timestamp, message: { role: "user", content: `${name} message` } },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}

const probe = createServer();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const port = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
const base = `http://127.0.0.1:${port}`;
const log = createWriteStream(join(artifacts, "server.log"));
const server = spawn(process.execPath, [mode === "start" ? join(root, "bin/production-server.js") : join(root, "node_modules/next/dist/bin/next"), mode, "-H", "127.0.0.1", "-p", String(port)], {
  cwd: root,
  env: { ...process.env, PI_WEB_E2E_ENGLISH_FIXTURE: mode === "dev" ? "1" : process.env.PI_WEB_E2E_ENGLISH_FIXTURE, PI_CODING_AGENT_DIR: agentDir, PI_WEB_PASSWORD: "", NEXT_TELEMETRY_DISABLED: "1", HISTFILE: process.platform === "win32" ? "NUL" : "/dev/null", BASH_SILENCE_DEPRECATION_WARNING: "1", SHELL: process.platform === "win32" ? process.env.SHELL : "/bin/bash" },
  stdio: ["ignore", "pipe", "pipe"],
});
server.stdout.pipe(log, { end: false });
server.stderr.pipe(log, { end: false });
const serverExit = once(server, "exit");
let browser;
try {
  for (let i = 0; ; i++) {
    const response = await fetch(`${base}/api/sessions`).catch(() => null);
    if (response?.ok) break;
    assert.ok(i < 120 && server.exitCode === null, "Server did not become ready");
    await delay(500);
  }
  // 开发模式会在第一次输入时编译 POST 路由，可能耗尽写入期限。先用不存在的 ID 只读预热。
  if (mode === "dev") {
    const probe = await fetch(`${base}/api/terminal/00000000000000000000000000000000`);
    assert.equal(probe.status, 404);
  }
  const channel = process.env.E2E_BROWSER_CHANNEL?.trim();
  browser = await chromium.launch(channel ? { channel } : {});
  for (const viewport of only && !only.includes("basic") ? [] : [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const context = await newContext(browser, { viewport, locale: "en-US" });
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    const errors = [];
    const created = new Set();
    let terminalStream;
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname === "/api/terminal" && request.method() === "POST") created.add(request.postDataJSON().id);
      if (url.pathname === "/api/terminal/events") terminalStream = url.searchParams;
    });
    const expectSharedStream = async () => {
      const ids = await page.evaluate(() => JSON.parse(sessionStorage.getItem("pi-web:terminal-tabs")).tabs.map((tab) => tab.id));
      assert.equal(ids.length, 2);
      assert.ok(terminalStream?.get("holder"), "the shared terminal stream identifies its page");
      assert.deepEqual(terminalStream.getAll("t").map((value) => value.split(":")[0]).sort(), ids.sort());
    };
    const ready = () => page.locator(".terminal-panel:visible .is-ready").waitFor();
    const text = () => page.locator(".terminal-panel:visible .xterm-rows").innerText();
    // xterm replaces its character spans asynchronously after a font change/refit.
    const expectFontWeight = (weight, bold = false) => page.waitForFunction(({ weight, bold }) => {
      const panel = [...document.querySelectorAll(".terminal-panel")].find((element) => element.getBoundingClientRect().width > 0);
      const character = panel?.querySelector(`.xterm-rows span${bold ? ".xterm-bold" : ":not(.xterm-bold)"}`);
      return character && getComputedStyle(character).fontWeight === String(weight);
    }, { weight, bold });
    const run = async (command) => {
      await page.locator(".terminal-panel:visible .xterm-helper-textarea").focus();
      await page.keyboard.type(command);
      await page.keyboard.press("Enter");
    };
    const waitOutput = (pattern) => page.waitForFunction((source) => {
      const panel = [...document.querySelectorAll(".terminal-panel")].find((element) => element.getBoundingClientRect().width > 0);
      return new RegExp(source).test(panel?.querySelector(".xterm-rows")?.textContent ?? "");
    }, pattern);
    const showSidebar = async () => {
      const button = page.getByRole("button", { name: "Show sidebar", exact: true });
      if (await button.count()) await button.click();
    };
    const showPanel = () => page.getByRole("button", { name: "Show file panel", exact: true }).click();
    const hidePanel = async () => {
      const panel = page.locator("#file-panel");
      if (!await panel.evaluate((element) => element.classList.contains("right-panel-open"))) return;
      // fork 桌面关闭按钮在顶部栏，移动端在面板内；移动端按钮没有 aria-expanded。
      const closeScope = viewport.width <= 640 ? panel : page;
      await closeScope.getByRole("button", { name: "Hide file panel", exact: true }).click();
      await page.locator("#file-panel.right-panel-closed").waitFor({ state: "attached" });
    };
    try {
      await page.goto(`${base}/?session=terminal-a1`);
      await page.getByText("Terminal session one message", { exact: true }).waitFor();
      await showSidebar();
      await page.getByRole("button", { name: "Open workspace terminal", exact: true }).click();
      await ready();
      // Windows 使用 PowerShell，验证两个独立 shell 及刷新后恢复，不执行下面的 Bash 命令。
      if (process.platform === "win32") {
        const pid = async (label) => {
          await ready();
          await run(`"${label}:" + $PID + ':' + (Split-Path -Leaf $PWD)`);
          await waitOutput(`${label}:[0-9]+:workspace-a`);
          return (await text()).match(new RegExp(`${label}:([0-9]+):workspace-a`))[1];
        };
        const first = await pid("FIRST");
        await page.getByRole("button", { name: "New terminal in this folder", exact: true }).click();
        const secondTab = page.getByRole("tab", { name: "Terminal: workspace-a (2)", exact: true });
        await secondTab.waitFor();
        const second = await pid("SECOND");
        assert.notEqual(first, second);
        await expectSharedStream();
        terminalStream = undefined;
        await page.reload();
        await secondTab.waitFor();
        assert.equal(await pid("RESUME"), second);
        await page.getByRole("tab", { name: "Terminal: workspace-a", exact: true }).click();
        assert.equal(await pid("BACK"), first);
        await expectSharedStream();
        assert.equal(created.size, 2);
        assert.deepEqual(errors, []);
        console.log(`PASS ${viewport.width}: two PowerShell sessions and reconnect`);
        continue;
      }
      await run("export PR695_TOKEN=alive; printf '\\nTOKEN:%s:%s\\n' \"$PR695_TOKEN\" \"$$\"");
      await waitOutput("TOKEN:alive:[0-9]+");
      const pid = (await text()).match(/TOKEN:alive:(\d+)/)[1];
      const [id] = created;
      assert.equal(created.size, 1);

      // A font change refits an existing xterm without restarting its shell or SSE.
      const fontConnections = [];
      const trackFontConnections = (request) => {
        if (/\/api\/terminal(?:$|\/events)/.test(new URL(request.url()).pathname)) fontConnections.push(request.url());
      };
      page.on("request", trackFontConnections);
      await hidePanel();
      await showSidebar();
      await openSidebarSettings(page);
      // 手机设置先显示分类列表，进入常规后才挂载字体控件。
      if (viewport.width <= 640) await page.getByRole("button", { name: "General", exact: true }).click();
      await page.getByRole("textbox", { name: "Monospace font", exact: true }).fill("monospace");
      await page.getByRole("slider", { name: "Monospace font weight", exact: true }).fill("600");
      await page.keyboard.press("Escape");
      if (viewport.width <= 640) {
        await page.locator(".sidebar-overlay-backdrop").click({ position: { x: viewport.width - 5, y: 100 } });
      }
      await showPanel();
      await ready();
      assert.match(await page.locator(".terminal-panel:visible .xterm-rows").evaluate((el) => getComputedStyle(el).fontFamily), /^monospace,/);
      await expectFontWeight(600);
      await run("printf '\\nFONT:%s:%s\\n' \"$PR695_TOKEN\" \"$$\"");
      await waitOutput(`FONT:alive:${pid}`);
      await run("printf '\\033[1mBOLD_FONT\\033[0m\\n'");
      await expectFontWeight(700, true);
      page.off("request", trackFontConnections);
      assert.deepEqual(fontConnections, [], "Font changes must not recreate terminals or reconnect streams");

      await hidePanel();
      await showSidebar();
      await page.getByText("note.txt", { exact: true }).click();
      await page.getByText("File viewer fixture", { exact: true }).waitFor();
      assert.equal(await page.locator(".terminal-panel").count(), 1);
      assert.equal(await page.locator(".terminal-panel").isVisible(), false);
      await page.getByRole("tab", { name: "Terminal: workspace-a", exact: true }).click();
      await ready();
      await hidePanel();
      await showSidebar();
      await page.getByText("Terminal session two", { exact: true }).click();
      await showPanel();
      await run("printf '\\nSESSION:%s:%s\\n' \"$PR695_TOKEN\" \"$$\"");
      await waitOutput(`SESSION:alive:${pid}`);

      // The terminal's own theme swaps xterm's palette in place and survives a reload.
      const waitForTerminalBackground = async (color) => {
        // xterm 6 将可见滚动区域迁至新容器，旧 viewport 不再承载调色板。
        const element = await page.locator(".terminal-panel:visible .xterm-scrollable-element").elementHandle();
        try {
          // 面板属性先提交，xterm 再在后续绘制中应用调色板，等待最终可见样式。
          await page.waitForFunction(({ element, color }) => getComputedStyle(element).backgroundColor === color, { element, color });
        } finally { await element.dispose(); }
      };
      const appTheme = await page.evaluate(() => document.documentElement.dataset.theme);
      await page.getByRole("button", { name: "Switch terminal to light theme", exact: true }).click();
      await page.locator('.terminal-panel:visible[data-terminal-theme="light"]').waitFor();
      await waitForTerminalBackground("rgb(251, 251, 252)");
      assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), appTheme);
      await run("printf '\\nTHEME:%s:%s\\n' \"$PR695_TOKEN\" \"$$\"");
      await waitOutput(`THEME:alive:${pid}`);

      // A program that asks the terminal a question and reads the answer, as vim does when it starts.
      await run("printf '\\033[>c'; read -rs -d c -t 5; printf '\\nQUERY:%s\\n' done");
      await waitOutput("QUERY:done");

      await page.reload();
      await ready();
      await page.locator('.terminal-panel:visible[data-terminal-theme="light"]').waitFor();
      await waitForTerminalBackground("rgb(251, 251, 252)");
      await page.getByRole("button", { name: "Switch terminal to dark theme", exact: true }).click();
      await waitForTerminalBackground("rgb(17, 19, 24)");
      assert.equal(await page.evaluate(() => localStorage.getItem("pi-web:terminal-theme")), "dark");
      await page.getByRole("button", { name: "Match terminal to app theme", exact: true }).click();
      for (const colorScheme of ["dark", "light"]) {
        await page.emulateMedia({ colorScheme });
        await page.locator(`.terminal-panel:visible[data-terminal-theme="${colorScheme}"]`).waitFor();
        await waitForTerminalBackground(colorScheme === "dark" ? "rgb(17, 19, 24)" : "rgb(251, 251, 252)");
      }
      assert.equal(await page.evaluate(() => localStorage.getItem("pi-web:terminal-theme")), "auto");
      await run("printf '\\nREFRESH:%s:%s\\n' \"$PR695_TOKEN\" \"$$\"");
      // The history drawn after the reload holds the question asked above. Its answer typed at
      // the prompt would have joined this command, which then never prints its line.
      await waitOutput(`REFRESH:alive:${pid}`);
      assert.doesNotMatch(await text(), /0;276;0c/, "replayed history must not type terminal answers at the prompt");
      assert.equal(created.size, 1, "refresh must reconnect, not create");

      await context.setOffline(true);
      await page.locator(".terminal-panel:visible .is-connecting").waitFor();
      await context.setOffline(false);
      await ready();
      await run("printf '\\nRECONNECT:%s:%s\\n' \"$PR695_TOKEN\" \"$$\"");
      await waitOutput(`RECONNECT:alive:${pid}`);
      assert.equal(((await text()).match(new RegExp(`REFRESH:alive:${pid}`, "g")) ?? []).length, 1, "reconnect must not replay delivered output");

      // The chat font size also sets the live terminal's (13px at its default) and refits the PTY.
      const xtermFontSize = () => page.locator(".terminal-panel:visible .xterm-rows").evaluate((el) => getComputedStyle(el).fontSize);
      const ptyColumns = async (label) => {
        await run(`printf '\\n${label}:%s\\n' "$(stty size)"`);
        await waitOutput(`${label}:[0-9]+ [0-9]+`);
        return Number((await text()).match(new RegExp(`${label}:\\d+ (\\d+)`))[1]);
      };
      assert.equal(await xtermFontSize(), "13px");
      const columnsBefore = await ptyColumns("COLS_BEFORE");
      fontConnections.length = 0;
      page.on("request", trackFontConnections);
      await hidePanel();
      await showSidebar();
      await openSidebarSettings(page);
      if (viewport.width <= 640) await page.getByRole("button", { name: "General", exact: true }).click();
      // 字体先更新，PTY 尺寸随后经异步请求应用；等服务端确认后再询问 shell 的列数。
      const [fontResize] = await Promise.all([
        page.waitForResponse((response) => {
          const request = response.request();
          if (new URL(response.url()).pathname !== `/api/terminal/${id}` || request.method() !== "POST") return false;
          const body = request.postDataJSON();
          return body?.type === "resize" && body.cols < columnsBefore;
        }),
        (async () => {
          await page.getByRole("slider", { name: "Chat & terminal font size", exact: true }).fill("18");
          await page.keyboard.press("Escape");
          if (viewport.width <= 640) {
            await page.locator(".sidebar-overlay-backdrop").click({ position: { x: viewport.width - 5, y: 100 } });
          }
          await showPanel();
          await ready();
        })(),
      ]);
      assert.ok(fontResize.ok(), "字体变化后的 PTY 尺寸必须已成功应用");
      assert.equal(await xtermFontSize(), "17px");
      assert.ok(await ptyColumns("COLS_AFTER") < columnsBefore, "A larger font must refit the PTY to fewer columns");
      page.off("request", trackFontConnections);
      assert.deepEqual(fontConnections, [], "A font size change must not recreate the terminal or reconnect its stream");

      await page.screenshot({ path: join(artifacts, `${viewport.width}.png`), fullPage: true });
      const dimensions = await page.locator(".terminal-panel:visible").evaluate((element) => {
        const panel = element.getBoundingClientRect();
        const screen = element.querySelector(".xterm-screen").getBoundingClientRect();
        return { panelWidth: panel.width, screenWidth: screen.width, screenHeight: screen.height, fits: screen.right <= panel.right + 1 && screen.bottom <= panel.bottom + 1 };
      });
      assert.ok(dimensions.screenWidth > 100 && dimensions.screenHeight > 100 && dimensions.fits, JSON.stringify(dimensions));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);

      await page.getByRole("button", { name: "Restart terminal", exact: true }).click();
      await page.waitForFunction((oldId) => {
        const saved = JSON.parse(sessionStorage.getItem("pi-web:terminal-tabs"));
        return saved.tabs.length === 1 && saved.tabs[0].id !== oldId;
      }, id);
      await ready();
      assert.equal((await fetch(`${base}/api/terminal/${id}`)).status, 404);
      await run("exit 7");
      await page.getByText("Process exited with code 7", { exact: true }).waitFor();
      const currentId = await page.evaluate(() => JSON.parse(sessionStorage.getItem("pi-web:terminal-tabs")).tabs[0].id);
      await page.getByRole("button", { name: "Terminate terminal workspace-a", exact: true }).click();
      await page.locator(".terminal-panel").waitFor({ state: "detached" });
      assert.equal((await fetch(`${base}/api/terminal/${currentId}`)).status, 404);

      let releaseCreation;
      const creationResponse = new Promise((resolve) => { releaseCreation = resolve; });
      await page.route("**/api/terminal", async (route) => {
        const response = await route.fetch();
        await creationResponse;
        await route.fulfill({ response });
      });
      await hidePanel();
      await showSidebar();
      await page.getByRole("button", { name: "Open workspace terminal", exact: true }).click();
      await page.getByRole("button", { name: "Terminate terminal workspace-a", exact: true }).click();
      releaseCreation();
      await page.locator(".terminal-panel").waitFor({ state: "detached" });
      await page.unroute("**/api/terminal");
      for (const terminalId of created) assert.equal((await fetch(`${base}/api/terminal/${terminalId}`)).status, 404);

      await showSidebar();
      await page.getByRole("button", { name: "Open workspace terminal", exact: true }).click();
      await ready();
      await run("export PR695_WORKSPACE=retained");

      // 同一目录的第二个终端：自己的 shell、带编号的标签，刷新后两个都保留。
      const createdBeforeSecond = created.size;
      await page.getByRole("button", { name: "New terminal in this folder", exact: true }).click();
      await page.getByRole("tab", { name: "Terminal: workspace-a (2)", exact: true }).waitFor();
      await ready();
      assert.equal(created.size, createdBeforeSecond + 1);
      // 由 shell 自己比较目录：长临时路径在 xterm 文本里会折行，无法完整读回。
      await run(`printf '\\nSECOND:%s:%s:%s\\n' "\${PR695_WORKSPACE:-none}" "$$" "$([ "$PWD" = ${JSON.stringify(workspace)} ] && echo same-folder || echo other-folder)"`);
      await waitOutput("SECOND:none:[0-9]+:same-folder");
      const secondPid = (await text()).match(/SECOND:none:(\d+)/)[1];
      await expectSharedStream();
      terminalStream = undefined;
      await page.reload();
      await ready();
      assert.equal(created.size, createdBeforeSecond + 1, "refresh must reconnect both, not create");
      await run("printf '\\nSECOND_AGAIN:%s\\n' \"$$\"");
      await waitOutput(`SECOND_AGAIN:${secondPid}`);
      await page.getByRole("tab", { name: "Terminal: workspace-a", exact: true }).click();
      await run("printf '\\nFIRST_AGAIN:%s\\n' \"$PR695_WORKSPACE\"");
      await waitOutput("FIRST_AGAIN:retained");
      await expectSharedStream();
      // Files 面板的终端按钮仍只显示该目录已有的终端，不再新建 shell。
      await hidePanel();
      await showSidebar();
      await page.getByRole("button", { name: "Open workspace terminal", exact: true }).click();
      await ready();
      assert.equal(created.size, createdBeforeSecond + 1, "the terminal button must not start another shell");
      await page.getByRole("tab", { name: "Terminal: workspace-a (2)", exact: true }).click();
      await page.getByRole("button", { name: "Terminate terminal workspace-a (2)", exact: true }).click();
      await page.getByRole("tab", { name: "Terminal: workspace-a (2)", exact: true }).waitFor({ state: "detached" });
      await page.getByRole("tab", { name: "Terminal: workspace-a", exact: true }).click();
      await ready();
      await hidePanel();
      await showSidebar();
      // fork 的项目标题只负责折叠；显式选中另一项目的会话，才切换终端的工作目录。
      const otherProject = page.getByRole("button").and(page.getByTitle(otherWorkspace, { exact: true }));
      if (await otherProject.getAttribute("aria-expanded") !== "true") await otherProject.click();
      await page.getByText("Other workspace session", { exact: true }).click();
      await page.getByText("Other workspace session message", { exact: true }).waitFor();
      await showSidebar();
      await page.getByRole("button", { name: "Open workspace terminal", exact: true }).click();
      await ready();
      const workspaceTabs = await page.evaluate(() => JSON.parse(sessionStorage.getItem("pi-web:terminal-tabs")).tabs);
      assert.deepEqual(workspaceTabs.map((tab) => tab.cwd).sort(), [workspace, otherWorkspace].sort());
      const otherId = workspaceTabs.find((tab) => tab.cwd === otherWorkspace).id;
      assert.equal((await (await fetch(`${base}/api/terminal/${otherId}`)).json()).cwd, otherWorkspace);
      await page.getByRole("tab", { name: "Terminal: workspace-a", exact: true }).click();
      await run("printf '\\nWORKSPACE:%s\\n' \"$PR695_WORKSPACE\"");
      await waitOutput("WORKSPACE:retained");
      await page.screenshot({ path: join(artifacts, `${viewport.width}-workspaces.png`), fullPage: true });
      for (const name of ["workspace-a", "workspace-b"]) {
        await page.getByRole("button", { name: `Terminate terminal ${name}`, exact: true }).click();
      }
      // 两个异步关闭请求可能尚未提交，等待集合为空，避免单元素 waitFor 的 strict-mode 竞争。
      await page.waitForFunction(() => document.querySelectorAll(".terminal-panel").length === 0);
      for (const terminalId of created) assert.equal((await fetch(`${base}/api/terminal/${terminalId}`)).status, 404);
      assert.deepEqual(errors, []);
      console.log(`PASS ${viewport.width}: real shell, files, sessions, refresh, reconnect, restart, exit, close during creation, a second terminal in one folder, workspace isolation`);
    } catch (error) {
      await page.screenshot({ path: join(artifacts, `failure-${viewport.width}.png`), fullPage: true });
      console.error(await page.locator("body").innerText());
      throw error;
    } finally {
      await context.close();
    }
  }
  if (!only || only.includes("touch-paste")) await touchPaste(browser);
} finally {
  await browser?.close();
  server.kill("SIGTERM");
  await serverExit;
  log.end();
}

// --- 手机粘贴：粘贴键与长按（lib/terminal-touch-paste.ts） ---

async function touchPaste(browser) {
  const context = await newContext(browser, {
    viewport: { width: 390, height: 844 }, locale: "en-US",
    hasTouch: true, isMobile: true, permissions: ["clipboard-read", "clipboard-write"],
  });
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const run = async (command) => {
    await page.locator(".terminal-panel:visible .xterm-helper-textarea").focus();
    await page.keyboard.type(command);
    await page.keyboard.press("Enter");
  };
  const waitOutput = (pattern) => page.waitForFunction((source) => {
    const panel = [...document.querySelectorAll(".terminal-panel")].find((element) => element.getBoundingClientRect().width > 0);
    return new RegExp(source).test(panel?.querySelector(".xterm-rows")?.textContent ?? "");
  }, pattern);
  const count = async (pattern) => ((await page.locator(".terminal-panel:visible .xterm-rows").innerText()).match(new RegExp(pattern, "g")) ?? []).length;
  const readLine = async (label) => {
    // READY_<label> 只由命令本身打印，不回显命令行：read 正在等待输入。
    if (process.platform === "win32") {
      await run(`'READY_' + '${label}'; $v = Read-Host; '${label}:[' + $v + ']'`);
    } else {
      await run(`printf '%s_%s\\n' READY ${label}; read -r X; printf '\\n${label}:[%s]\\n' "$X"`);
    }
    await waitOutput(`READY_${label}`);
    await page.waitForTimeout(200);
  };
  try {
    await page.goto(`${base}/?session=terminal-a1`);
    await page.getByText("Terminal session one message", { exact: true }).waitFor();
    const showSidebar = page.getByRole("button", { name: "Show sidebar", exact: true });
    if (await showSidebar.count() && await showSidebar.isVisible()) await showSidebar.click();
    await page.getByRole("button", { name: "Open workspace terminal", exact: true }).click();
    await page.locator(".terminal-panel:visible .is-ready").waitFor();
    const textarea = page.locator(".terminal-panel:visible .xterm-helper-textarea");

    // 粘贴键读取剪贴板并只向终端输入一次。
    const pasteKey = page.getByRole("button", { name: "Paste", exact: true });
    await pasteKey.waitFor();
    await readLine("KEY");
    await page.evaluate(() => navigator.clipboard.writeText("key-pw-1"));
    await pasteKey.click();
    await page.waitForTimeout(300);
    await page.keyboard.press("Enter");
    await waitOutput("KEY:\\[key-pw-1\\]");
    assert.equal(await count("KEY:\\[key-pw-1\\]"), 1);
    assert.ok(await textarea.evaluate((el) => el === document.activeElement), "the Paste key keeps the focus in the terminal");

    // 触摸把 xterm 隐藏文本框移到手指下，可编辑且不透明，让 iOS 长按菜单（粘贴）作用在它上面。
    const cdp = await context.newCDPSession(page);
    const screen = await page.locator(".terminal-panel:visible .xterm-screen").boundingBox();
    const point = { x: Math.round(screen.x + screen.width / 2), y: Math.round(screen.y + screen.height / 2) };
    await readLine("HOLD");
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    const held = await textarea.evaluate((el, { x, y }) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return {
        under: document.elementFromPoint(x, y) === el,
        centre: [Math.round(rect.left + rect.width / 2), Math.round(rect.top + rect.height / 2)],
        size: [rect.width, rect.height],
        opacity: style.opacity,
        userSelect: style.webkitUserSelect || style.userSelect,
        color: style.color,
      };
    }, point);
    assert.deepEqual(held, {
      under: true, centre: [point.x, point.y], size: [44, 44], opacity: "1", userSelect: "text", color: "rgba(0, 0, 0, 0)",
    });
    // 模拟菜单的粘贴：向文本框派发带剪贴板文本的 paste 事件。
    const left = await textarea.evaluate((el) => {
      const data = new DataTransfer();
      data.setData("text/plain", "hold-pw-2");
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
      return el.value;
    });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    assert.equal(left, "", "the pasted text must not stay in the hidden text box");
    await page.keyboard.press("Enter");
    await waitOutput("HOLD:\\[hold-pw-2\\]");
    assert.equal(await count("HOLD:\\[hold-pw-2\\]"), 1, "pasted once");
    // 粘贴后 xterm 已把文本框放回光标处。
    await page.waitForFunction(() => !document.querySelector(".terminal-panel .xterm.touch-paste-held"));
    const back = await textarea.evaluate((el) => el.getBoundingClientRect().width);
    assert.ok(back < 44, `text box back at the cursor (${back}px wide)`);

    // 拖动保持开始时命中的目标（输出），而不是移到手指下的文本框。
    // （xterm 6.0 自身没有触摸滚动；这里为以后保留这条路径。）避开光标处：浏览器触摸调整会把光标旁的触摸送到文本框。
    const drag = { x: Math.round(screen.x + screen.width - 40), y: Math.round(screen.y + screen.height - 120) };
    await page.evaluate(() => {
      window.__touchTargets = [];
      document.addEventListener("touchmove", (event) => window.__touchTargets.push(event.target.className), { capture: true });
    });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [drag] });
    for (let step = 1; step <= 5; step++) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: drag.x, y: drag.y - step * 20 }] });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    const targets = await page.evaluate(() => window.__touchTargets);
    assert.ok(targets.length > 0 && targets.every((name) => !String(name).includes("xterm-helper-textarea")), JSON.stringify(targets));
    await page.screenshot({ path: join(artifacts, "touch-paste.png") });
    await page.getByRole("button", { name: /^Terminate terminal/ }).click();
    await page.locator(".terminal-panel").waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
    console.log("PASS touch paste: Paste key, press-and-hold text box, drag target");
  } catch (error) {
    await page.screenshot({ path: join(artifacts, "failure-touch-paste.png") });
    throw error;
  } finally {
    await context.close();
  }
}
