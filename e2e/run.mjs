// Adapted from @Nuctori's script-style CI/E2E fixtures in PR #617 (issue #599).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { checkFilePanel, filePanelFixture } from "./file-panel.mjs";
import { checkFileEditing, prepareFileEditing } from "./file-editing.mjs";
import { checkExtensionDialogSizing, checkExtensionDialogs, extensionSource } from "./extension-dialog.mjs";
import { checkChatAppearance } from "./chat-appearance.mjs";
import { checkComposerFastTyping, checkComposerFocus } from "./composer-focus.mjs";
import { checkCodeBackground } from "./code-background.mjs";
import { checkModelDiscovery } from "./model-discovery.mjs";
import { checkModelContext } from "./model-context.mjs";
import { checkResponsiveLayout } from "./responsive-layout.mjs";
import { newContext } from "./browser-context.mjs";
import { checkTaskReturns, taskReturnFixture, checkTaskReturnRegressions, taskReturnRegressionFixture } from "./task-returns.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const mode = process.env.E2E_SERVER_MODE || "dev";
assert.ok(mode === "dev" || mode === "start", "E2E_SERVER_MODE must be dev or start");
assert.ok(mode !== "dev" || !existsSync(join(root, ".next/dev/lock")), "Use a checkout without an active dev server");
const artifactSubdir = process.env.E2E_ARTIFACT_SUBDIR;
assert.ok(artifactSubdir === undefined || /^[a-z0-9-]+$/.test(artifactSubdir), "E2E_ARTIFACT_SUBDIR 只能使用小写字母、数字和连字符");
const artifacts = join(root, "test-results/e2e", artifactSubdir || "");
mkdirSync(artifacts, { recursive: true });
const agentDir = mkdtempSync(join(tmpdir(), "pi-web-e2e-"));
const project = join(agentDir, "project");
const sessionDir = join(agentDir, "sessions", "e2e");
mkdirSync(project);
const previewFile = join(project, "preview.html");
writeFileSync(previewFile, filePanelFixture);
const editingFiles = prepareFileEditing(project);
mkdirSync(join(project, "src"));
writeFileSync(join(project, "src", "layout-example.ts"), "export const layoutExample = true;\n");
mkdirSync(sessionDir, { recursive: true });
const timestamp = "2026-08-23T00:00:00.000Z";
// 与真实会话一致使用 UUID，避免产物等接口按会话 ID 契约拒绝测试夹具。
const LONG = "00000000-0000-4000-8000-000000000001";
const BRANCH = "00000000-0000-4000-8000-000000000002";
const RICH = "00000000-0000-4000-8000-000000000003";
const COMPACTED = "00000000-0000-4000-8000-000000000004";
const APPEND = "00000000-0000-4000-8000-000000000005";
const CODE_BACKGROUND = "00000000-0000-4000-8000-000000000006";
const SIDE = "00000000-0000-4000-8000-000000000007";
const TASK_RETURNS = "00000000-0000-4000-8000-000000000008";
const TASK_RETURN_REGRESSIONS = "00000000-0000-4000-8000-000000000009";
const taskReturnsOnly = process.argv.includes("--task-returns-only");
const text = (i) => `E2E message ${String(i).padStart(4, "0")}`;
const ids = (start, end) => Array.from({ length: end - start }, (_, i) => `e${start + i}`);

function message(id, parentId, role, content) {
  return { type: "message", id, parentId, timestamp, message: { role, content } };
}

function writeSession(id, entries, parentId) {
  const header = { type: "session", version: 3, id, timestamp, cwd: project,
    ...(parentId ? { parentSession: join(sessionDir, `2026-08-23T00-00-00-000Z_${parentId}.jsonl`) } : {}) };
  writeFileSync(join(sessionDir, `2026-08-23T00-00-00-000Z_${id}.jsonl`),
    [header, ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}

let server;
let serverExited;
let browser;
let page;
let context;
let serverError;
const serverLog = createWriteStream(join(artifacts, "server.log"));
const interrupt = () => {
  process.exitCode = 1;
  server?.kill("SIGTERM");
  void browser?.close().catch(() => {});
};
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);

try {
  // Seed before startup so the first catalogue scan sees every fixture.
  mkdirSync(join(agentDir, "extensions"));
  writeFileSync(join(agentDir, "extensions", "e2e-dialog.js"), extensionSource);
  const longEntries = Array.from({ length: 5000 }, (_, i) =>
    message(`e${i}`, i ? `e${i - 1}` : null, i % 2 ? "assistant" : "user", text(i)));
  longEntries.splice(1, 0, message("alternate", "e0", "user", "E2E alternate history branch"));
  writeSession(LONG, longEntries);
  writeSession(TASK_RETURNS, taskReturnFixture(timestamp));
  writeSession(TASK_RETURN_REGRESSIONS, taskReturnRegressionFixture(timestamp));
  writeSession(BRANCH, [
    message("root", null, "user", "Branch root"),
    message("old", "root", "assistant", "Inactive branch answer"),
    message("new", "root", "assistant", "Active branch answer"),
  ]);
  const toolResult = message("result", "call", "toolResult", [{ type: "text", text: "E2E tool output" }]);
  Object.assign(toolResult.message, { toolCallId: "t1", toolName: "bash", isError: false });
  const richEntries = [
    message("user", null, "user", "Render **E2E markdown**"),
    message("call", "user", "assistant", [
      { type: "thinking", thinking: "" },
      { type: "thinking", thinking: "E2E intermediate reasoning\nIntermediate thinking details." },
      { type: "text", text: "E2E process paragraph.\n\n".repeat(20) },
      { type: "toolCall", id: "t1", name: "bash", arguments: { command: "echo E2E tool output" } },
    ]),
    toolResult,
    message("answer", "result", "assistant", [
      { type: "thinking", thinking: "" },
      { type: "thinking", thinking: "E2E follow-up reasoning\nFollow-up thinking details." },
      { type: "text", text: "E2E process note" },
      { type: "thinking", thinking: "E2E final reasoning\nFinal thinking details." },
      { type: "text", text:
        "E2E final answer\n\n```npm test``` runs it.\n\nThen \\(x+y\\)\n\n- ```js\n  console.log('E2E code');\n  // \\(raw\\)\n  ```\n\nThen \\(z+w\\)\n\n"
        + "| Kind | " + "Long headings should wrap without stretching the table. ".repeat(8) + " |\n| --- | --- |\n"
        + "| Text | " + "Long sentences should wrap while wide tables keep their natural column widths. ".repeat(8) + " |\n"
        + "| 中文 | " + "表格中的长句应该自然换行，多列表格仍然可以横向滚动。".repeat(12) + " |\n"
        + "| URL | https://example.invalid/" + "long-path-segment".repeat(24) + " |\n"
        + "| Code | `" + "long_identifier_".repeat(24) + "` |\n\n"
        + "| " + Array.from({ length: 8 }, (_, i) => `Column ${i + 1}`).join(" | ") + " |\n"
        + "| " + Array(8).fill("---").join(" | ") + " |\n"
        + "| " + Array.from({ length: 8 }, (_, i) => `release-20260901-${String(i + 1).padStart(6, "0")}`).join(" | ") + " |\n\n"
        + "E2E answer paragraph.\n\n".repeat(20)
        + "## E2E reading position\n\n"
        + "E2E answer paragraph.\n\n".repeat(20),
      },
    ]),
  ];
  Object.assign(richEntries.at(-1).message, { provider: "test", model: "E2E Model" });
  writeSession(RICH, richEntries);
  const sideQuestion = "E2E unique side conversation about copper cooling";
  writeSession(SIDE, [
    { type: "custom", customType: "pi-web:side", id: "side-meta", parentId: null, timestamp,
      data: { version: 1, parentSessionId: RICH, createdAt: timestamp } },
    message("inherited", "side-meta", "user", "E2E inherited-only question"),
    { type: "custom_message", customType: "pi-web:side-boundary", id: "side-boundary", parentId: "inherited", timestamp, content: "Side chat boundary", display: false },
    message("side-old-question", "side-boundary", "user", "Previous side chat question"),
    message("side-old-hit", "side-old-question", "assistant", [{ type: "text", text: "The first block is unrelated." }, { type: "text", text: "The archived alloy recommendation is ready." }]),
    message("side-question", "side-boundary", "user", sideQuestion),
    message("side-reply", "side-question", "assistant", "The copper cooling calculation is complete."),
  ], RICH);
  writeSession(CODE_BACKGROUND, [
    message("user", null, "user", "E2E code background"),
    message("answer", "user", "assistant", [{ type: "text", text:
      "```js\nconst x = 1;\n```\n\n```mermaid\ngraph TD\n A --> B\n```",
    }]),
  ]);
  // The default page is 50 *visible* messages (user / assistant / compaction).
  // toolResults ride along free after #810, so 48 tool-call assistants + the
  // final answer + the divider fill that window; the user prompt is the 51st
  // visible entry and must stay outside the first page.
  const compactedEntries = [
    message("user", null, "user", "E2E prompt outside the compacted page"),
    { type: "compaction", id: "compact", parentId: "user", timestamp, summary: "E2E compaction anchor", firstKeptEntryId: "user", tokensBefore: 100 },
  ];
  for (let i = 0; i < 48; i++) {
    compactedEntries.push(message(`call${i}`, compactedEntries.at(-1).id, "assistant", [
      { type: "toolCall", id: `t${i}`, name: "bash", arguments: { command: `echo step${i}` } },
    ]));
    const result = message(`result${i}`, `call${i}`, "toolResult", [{ type: "text", text: `step${i}` }]);
    Object.assign(result.message, { toolCallId: `t${i}`, toolName: "bash", isError: false });
    compactedEntries.push(result);
  }
  compactedEntries.push(message("answer", "result47", "assistant", [{ type: "text", text:
    "E2E compacted answer paragraph.\n\n".repeat(20)
    + "## E2E compacted heading\n\n"
    + "E2E compacted answer paragraph.\n\n".repeat(20),
  }]));
  writeSession(COMPACTED, compactedEntries);
  writeSession(APPEND, [
    message("root", null, "user", "E2E wrapper root"),
    message("reply", "root", "assistant", "E2E wrapper reply"),
  ]);

  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  const base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [mode === "start" ? join(root, "bin/production-server.js") : join(root, "node_modules/next/dist/bin/next"), mode, "-H", "127.0.0.1", "-p", String(port)], {
    cwd: root,
    env: { ...process.env, PI_WEB_E2E_ENGLISH_FIXTURE: mode === "dev" ? "1" : process.env.PI_WEB_E2E_ENGLISH_FIXTURE, PI_CODING_AGENT_DIR: agentDir, PI_WEB_PASSWORD: "", NEXT_TELEMETRY_DISABLED: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.once("error", (error) => { serverError = error; });
  serverExited = once(server, "exit");
  server.stdout.pipe(serverLog, { end: false });
  server.stderr.pipe(serverLog, { end: false });

  async function api(path, status = 200) {
    const response = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(30_000) });
    assert.equal(response.status, status, path);
    return response.json();
  }

  async function post(path, body) {
    const response = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    assert.ok(response.ok, `POST ${path} -> ${response.status}`);
    return response.json();
  }

  const deadline = Date.now() + 120_000;
  while (true) {
    if (serverError) throw serverError;
    assert.equal(server.exitCode, null, "Server exited before readiness; see server.log");
    const response = await fetch(`${base}/api/sessions`, { signal: AbortSignal.timeout(5000) }).catch(() => null);
    if (response?.ok) {
      const { sessions } = await response.json();
      assert.deepEqual(sessions.map((session) => session.id).sort(), [LONG, BRANCH, RICH, COMPACTED, APPEND, CODE_BACKGROUND, SIDE, TASK_RETURNS, TASK_RETURN_REGRESSIONS].sort());
      break;
    }
    assert.ok(Date.now() < deadline, "Server readiness timed out; see server.log");
    await delay(250);
  }

  const detail = await api(`/api/sessions/${LONG}?deferThinking=1&deferMedia=1`);
  assert.deepEqual(detail.context.entryIds, ids(4950, 5000));
  assert.equal(detail.context.messages.length, 50);
  assert.equal(detail.context.hasMore, true);
  assert.ok(JSON.stringify(detail).length < 100_000, "Detail transferred unbounded history");
  const tail = await api(`/api/sessions/${LONG}/context?tail=50`);
  assert.deepEqual(tail.context.entryIds, ids(4950, 5000));
  assert.equal(tail.context.messages.length, 50);
  const selectedBranch = await api(`/api/sessions/${BRANCH}/context?leafId=old`);
  assert.deepEqual(selectedBranch.context.entryIds, ["root", "old"]);
  // 单次读取旁支不会切换活动叶子。继续向前翻页时仍要指定同一个分支。
  const foreignPage = await api(`/api/sessions/${BRANCH}/context?before=old&tail=1`);
  assert.equal(foreignPage.leafId, "new");
  assert.deepEqual(foreignPage.context.entryIds, []);
  const rootPage = await api(`/api/sessions/${BRANCH}/context?leafId=old&before=old&tail=1`);
  assert.deepEqual(rootPage.context.entryIds, ["root"]);
  assert.equal(rootPage.context.hasMore, false);
  const beforeRoot = await api(`/api/sessions/${BRANCH}/context?before=root`);
  assert.deepEqual(beforeRoot.context.entryIds, []);
  assert.equal(beforeRoot.context.hasMore, false);
  await api("/api/sessions/e2e-does-not-exist", 404);
  await api("/api/files/..%2F..%2Fetc%2Fpasswd?type=read", 403);
  const thinkingProbe = await fetch(`${base}/api/sessions/${RICH}/entries/call/thinking?blockIndex=1`);
  assert.equal(thinkingProbe.status, 200, `thinking endpoint: ${await thinkingProbe.text()}`);
  const compacted = await api(`/api/sessions/${COMPACTED}`);
  assert.equal(compacted.context.entryIds[0], "compact");
  assert.equal(compacted.context.messages.some((entry) => entry.role === "user"), false);
  console.log("PASS: bounded history, branch context, pagination root, and API errors");

  const receipt = await post(`/api/sessions/${LONG}/read`, {});
  assert.ok(Number.isSafeInteger(receipt.readAt) && receipt.readAt > 0);
  const receiptSnapshot = await api("/api/agent/running");
  assert.equal(receiptSnapshot.readAt[LONG], receipt.readAt, "A fresh poll shares the persisted read with other browsers");
  assert.ok(receiptSnapshot.serverNow >= receipt.readAt);

  // 外部写入通过界面实际使用的 /context 检测；普通详情仍可按需强制刷新。
  {
    const file = join(sessionDir, `2026-08-23T00-00-00-000Z_${APPEND}.jsonl`);
    await post(`/api/agent/${APPEND}`, { type: "get_state" });
    const beforeAppend = await api(`/api/sessions/${APPEND}`);
    assert.deepEqual(beforeAppend.context.entryIds, ["root", "reply"], "the wrapper must serve its own snapshot first");
    appendFileSync(file, `${JSON.stringify(message("external", "reply", "assistant", "E2E external append"))}\n`);
    const ordinaryRead = await api(`/api/sessions/${APPEND}`);
    assert.deepEqual(ordinaryRead.context.entryIds, ["root", "reply"], "post-turn reads must not probe disk");
    assert.equal(ordinaryRead.wrapperRebuilt, undefined);
    const afterContext = await api(`/api/sessions/${APPEND}/context?tail=50`);
    assert.deepEqual(afterContext.context.entryIds, ["root", "reply", "external"], "the UI context path must see the append");
    const afterForce = await api(`/api/sessions/${APPEND}?force=1`);
    assert.deepEqual(afterForce.context.entryIds, ["root", "reply", "external"]);
    const again = await api(`/api/sessions/${APPEND}`);
    assert.deepEqual(again.context.entryIds, ["root", "reply", "external"], "repeated reads must stay stable");
    const appended = await api(`/api/sessions/${APPEND}/context?tail=1`);
    assert.deepEqual(appended.context.entryIds, ["external"], "the appended entry must be readable on its own");
    console.log("PASS: external session-file appends are visible on the UI context path");
  }

  if (mode === "dev") {
    // Turbopack 冷编译在外置盘上可超过客户端 10s 的状态读取期限（实测 14.7s）。
    // 先编译页面与只读状态路由，再验证浏览器行为；生产模式仍从冷页面开始，错误收集不放宽。
    const compiledPage = await fetch(base, { signal: AbortSignal.timeout(60_000) });
    assert.equal(compiledPage.status, 200);
    await api(`/api/sessions/${LONG}/state`);
  }
  // 默认用 Playwright 自带的 Chromium；某些机器（Windows 上 `playwright install` 走不动下载）
  // 可以用已装的 Google Chrome / Edge：E2E_BROWSER_CHANNEL=chrome|msedge。
  const browserChannel = process.env.E2E_BROWSER_CHANNEL?.trim();
  browser = await chromium.launch(browserChannel ? { channel: browserChannel } : {});
  for (const viewport of (process.argv.includes("--layout-only") ? [] : [{ width: 1280, height: 800 }, { width: 390, height: 844 }])) {
    context = await newContext(browser, { viewport, locale: "en-US" });
    await context.tracing.start({ screenshots: true, snapshots: true });
    page = await context.newPage();
    if (taskReturnsOnly) {
      await checkTaskReturns(page, { base, sessionId: TASK_RETURNS, artifacts });
      await checkTaskReturnRegressions(page, { base, sessionId: TASK_RETURN_REGRESSIONS, otherSessionId: TASK_RETURNS });
      await context.tracing.stop({ path: join(artifacts, `task-returns-${viewport.width}.zip`) });
      await context.close();
      page = undefined;
      context = undefined;
      continue;
    }
    page.setDefaultTimeout(30_000);
    const errors = [];
    const olderPages = [];
    const olderResponses = new Map();
    const isOlderContextResponse = (response) => {
      const url = new URL(response.url());
      return url.pathname === `/api/sessions/${LONG}/context` && url.searchParams.has("before");
    };
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (event) => { if (event.type() === "error") errors.push(event.text()); });
    page.on("response", (response) => {
      if (response.url().startsWith(base) && response.status() >= 500) errors.push(`${response.status()} ${response.url()}`);
      if (isOlderContextResponse(response)) {
        const before = new URL(response.url()).searchParams.get("before");
        olderResponses.set(before, response);
      }
    });
    // 桌面端先验证冷打开和大纲跳转。手机端直接翻页，先让会话就绪，避免建连时
    // 从磁盘切到运行态的首屏补读覆盖刚翻出的历史，导致分页断言取到另一版窗口。
    if (viewport.width <= 600) await post(`/api/agent/${LONG}`, { type: "get_state" });
    // Next dev cold-compiles the page and state route independently; allow both before judging hydration.
    const stateReady = page.waitForResponse(
      (response) => new URL(response.url()).pathname === `/api/sessions/${LONG}/state`,
      { timeout: 60_000 },
    );
    await page.goto(`${base}/?session=${LONG}`, { waitUntil: "domcontentloaded" });
    assert.equal((await stateReady).status(), 200);
    await page.getByText(text(4999), { exact: true }).waitFor();
    const latestUser = page.getByText(text(4998), { exact: true });
    await latestUser.waitFor({ state: "attached" });
    const sentinel = page.getByText(/^Scroll up to load earlier messages \(\d+ hidden\)$/);
    await sentinel.waitFor({ state: "attached" });
    // minimap 从会话第一轮开始编号，而不是从已加载的页开始（#791）：
    // e0..e4949 共 2475 条用户消息，询问 text(4998) 的是第 2500 轮。
    const readMinimapTurn = async (screenshot) => {
      const node = page.locator("[data-minimap-node-index='0']");
      await node.waitFor();
      const rect = await node.boundingBox();
      assert.ok(rect);
      await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
      const preview = page.locator("[data-minimap-preview-box]");
      const turn = preview.locator("[data-minimap-preview-index]").filter({ hasText: text(4998) });
      // 哨兵可额外预取一页；核对同一 DOM 快照中的实际历史边界，不能假设只有手动触发的两页。
      await page.waitForFunction(() => {
        const preview = document.querySelector("[data-minimap-preview-box]");
        const ids = [...document.querySelectorAll("[data-chat-scroll-container] [data-entry-id]")]
          .map((element) => element.dataset.entryId).filter((id) => /^e\d+$/.test(id)).map((id) => Number(id.slice(1)));
        const unloadedCount = preview?.querySelectorAll("[data-minimap-outline-entry]").length ?? 0;
        return ids.length > 0 && unloadedCount === Math.min(...ids) / 2;
      });
      const result = await turn.evaluate((element) => {
        const preview = element.closest("[data-minimap-preview-box]");
        const ids = [...document.querySelectorAll("[data-chat-scroll-container] [data-entry-id]")]
          .map((entry) => entry.dataset.entryId).filter((id) => /^e\d+$/.test(id)).map((id) => Number(id.slice(1)));
        return {
          number: element.querySelector("span[aria-hidden='true']").textContent,
          unloadedCount: preview.querySelectorAll("[data-minimap-outline-entry]").length,
          firstRendered: Math.min(...ids),
        };
      });
      await page.screenshot({ path: join(artifacts, screenshot) });
      await page.mouse.move(0, 0);
      await preview.waitFor({ state: "detached" });
      return result;
    };
    if (viewport.width > 600) {
      const firstPage = await readMinimapTurn("minimap-turns-first-page.png");
      assert.equal(firstPage.number, "2500", "Minimap turns are numbered from the session's first turn");
      assert.equal(firstPage.unloadedCount, firstPage.firstRendered / 2, "Full outline lists all unloaded earlier turns without loading the chat");

      // 双击大纲里最早的一轮：它还没加载，客户端要连续翻页把它带进来，再把渲染窗口
      // 移到它所在的消息组。只挂载最近 160 组或卡在翻页上限时，跳转会静默停在原地。
      const railNode = page.locator("[data-minimap-node-index='0']");
      const railRect = await railNode.boundingBox();
      assert.ok(railRect);
      await page.mouse.move(railRect.x + railRect.width / 2, railRect.y + railRect.height / 2);
      const outlineFirstTurn = page.locator("[data-minimap-preview-box] [data-minimap-outline-entry='e0']");
      await outlineFirstTurn.waitFor();
      await outlineFirstTurn.dblclick();
      const firstTurnAnchor = page.locator('[data-chat-scroll-container] [data-entry-id="e0"]');
      await firstTurnAnchor.first().waitFor({ state: "attached", timeout: 90_000 });
      await page.waitForFunction(() => {
        const container = document.querySelector("[data-chat-scroll-container]");
        const element = container?.querySelector('[data-entry-id="e0"]');
        if (!container || !element) return false;
        const box = element.getBoundingClientRect();
        const view = container.getBoundingClientRect();
        return box.bottom > view.top && box.top < view.bottom;
      }, undefined, { timeout: 30_000 });
      await page.screenshot({ path: join(artifacts, "minimap-jump-first-turn.png") });
      await page.mouse.move(0, 0);
      // 回到首屏状态：后面的历史分页断言仍从只有页尾开始。
      await page.goto(`${base}/?session=${LONG}`, { waitUntil: "domcontentloaded" });
      await page.getByText(text(4999), { exact: true }).waitFor();
      await sentinel.waitFor({ state: "attached" });
    }
    const triggerOlderPage = async (seen) => {
      const responsePromise = page.waitForResponse((response) => isOlderContextResponse(response)
        && !seen.has(new URL(response.url()).searchParams.get("before")));
      for (let attempt = 0; attempt < 40; attempt++) {
        await sentinel.evaluate((element) => element.scrollIntoView({ block: "start", behavior: "instant" }));
        const response = await Promise.race([responsePromise, delay(250).then(() => null)]);
        if (response) return response;
        await page.getByText(text(4999), { exact: true }).evaluate((element) => element.scrollIntoView({ block: "end", behavior: "instant" }));
      }
      return responsePromise;
    };

    // Observer 可能在断言前扩展本地渲染窗口并预取第一页历史；
    // 这里只验证后续两次请求，不假设浏览器仍停留在初始 50 条边界。
    for (let turn = 0; turn < 2; turn++) {
      const response = await triggerOlderPage(new Set(olderPages.map((pageData) => pageData.beforeId)));
      const older = (await response.json()).context;
      olderPages.push({
        status: response.status(),
        beforeId: new URL(response.url()).searchParams.get("before"),
        context: older,
      });
      await page.getByText(text(4999), { exact: true }).evaluate((element) => element.scrollIntoView({ block: "end", behavior: "instant" }));
    }
    await latestUser.waitFor({ state: "attached" });
    assert.equal(await latestUser.textContent(), text(4998), "Prepending history must keep the latest message available");
    assert.equal(olderPages.length, 2, "Scrolling must fetch two consecutive older pages");
    let oldest;
    const verifiedCursors = new Set();
    for (const pageData of olderPages.sort((a, b) => Number(b.beforeId.slice(1)) - Number(a.beforeId.slice(1)))) {
      assert.equal(pageData.status, 200);
      assert.match(pageData.beforeId, /^e\d+$/);
      const before = Number(pageData.beforeId.slice(1));
      // 观察者与手动滚动都可能看到已校验过的同一游标。
      if (verifiedCursors.has(before)) continue;
      // 两次手动滚动之间可能还有哨兵预取，逐页校验实际拿到的响应。
      while (oldest !== undefined && before < oldest) {
        const intermediate = olderResponses.get(`e${oldest}`);
        assert.ok(intermediate, `缺少历史分页 e${oldest}`);
        assert.equal(intermediate.status(), 200);
        const { context } = await intermediate.json();
        const start = oldest - context.entryIds.length;
        assert.ok(start < oldest);
        assert.deepEqual(context.entryIds, ids(start, oldest));
        assert.equal(context.oldestEntryId, `e${start}`);
        oldest = start;
        verifiedCursors.add(oldest + context.entryIds.length);
      }
      if (oldest !== undefined) assert.equal(before, oldest);
      verifiedCursors.add(before);
      const older = pageData.context;
      const pageStart = before - older.entryIds.length;
      assert.deepEqual(older.entryIds, ids(pageStart, before));
      assert.equal(older.messages.length, older.entryIds.length);
      oldest = pageStart;
      assert.equal(older.oldestEntryId, `e${oldest}`);
      assert.equal(older.hasMore, true);
    }
    assert.equal(typeof oldest, "number");
    await page.locator(`[data-entry-id="e${oldest}"]`).first().waitFor({ state: "attached" });
    const rendered = (await page.getByText(/^E2E message \d{4}$/).allTextContents())
      // The sidebar also displays the first message as the session title.
      .filter((value) => value !== text(0));
    const firstRendered = Number(rendered[0]?.slice("E2E message ".length));
    assert.ok(Number.isInteger(firstRendered) && firstRendered <= oldest,
      "Rendered history may include an older contiguous prefix restored from the client cache");
    assert.deepEqual(rendered,
      Array.from({ length: 5000 - firstRendered }, (_, i) => text(firstRendered + i)), "Missing, reordered, or duplicate chat messages");
    if (viewport.width > 600) {
      const pagedTurn = await readMinimapTurn("minimap-turns-paged.png");
      assert.equal(pagedTurn.number, "2500", "Loading older pages must not renumber minimap turns");
      assert.equal(pagedTurn.unloadedCount, pagedTurn.firstRendered / 2);
    }
    await page.screenshot({ path: join(artifacts, `history-${viewport.width}.png`) });

    await page.goto(`${base}/?session=${BRANCH}`, { waitUntil: "domcontentloaded" });
    await page.getByText("Active branch answer", { exact: true }).waitFor();
    assert.equal(await page.getByText("Inactive branch answer", { exact: true }).count(), 0);
    if (viewport.width > 600) {
      // 真正走浏览器挂载路径，而不只直接命中 ?force=1 接口。
      await page.goto(`${base}/?session=${APPEND}`, { waitUntil: "domcontentloaded" });
      await page.getByText("E2E external append", { exact: true }).waitFor();
      await post(`/api/agent/${APPEND}`, { type: "get_state" });
      const file = join(sessionDir, `2026-08-23T00-00-00-000Z_${APPEND}.jsonl`);
      appendFileSync(file, `${JSON.stringify(message("ui-external", "external", "assistant", "E2E UI external append"))}\n`);
      await page.goto(`${base}/?session=${BRANCH}`, { waitUntil: "domcontentloaded" });
      await page.getByText("Active branch answer", { exact: true }).waitFor();
      await page.goto(`${base}/?session=${APPEND}`, { waitUntil: "domcontentloaded" });
      await page.getByText("E2E UI external append", { exact: true }).waitFor();
    }
    const thinkingRequests = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.endsWith("/thinking")) thinkingRequests.push(request.url());
    });
    await page.goto(`${base}/?session=${RICH}`, { waitUntil: "domcontentloaded" });
    await page.locator("strong").filter({ hasText: "E2E markdown" }).waitFor();
    await page.locator("pre").filter({ hasText: "console.log('E2E code');" }).waitFor();
    await page.getByText("E2E final answer", { exact: true }).waitFor();
    const processDetails = page.getByRole("button", { name: /^Process details/ });
    // 耗时时间条也有 Thinking 按钮；这里只统计正文卡片，不能把定位入口当成正文。
    const thinking = page.locator("[data-thinking-block]").getByRole("button", { name: /^Thinking/ });
    // 正文段落把这一轮的过程详情切成三组：工具调用前、工具输出与「过程说明」之间、答复前的最后一段思考。
    // 正文可能先于英语语言包显示，等可访问名称就绪后仍须恰好有三组。
    await processDetails.first().waitFor({ state: "attached" });
    const processGroupCount = await processDetails.count();
    assert.equal(processGroupCount, 3);
    assert.equal(await thinking.count(), 0, "All thinking stays inside process details");
    const finalMessage = page.locator("[data-entry-id='answer']");
    const tables = finalMessage.last().locator(".markdown-table-wrap");
    assert.equal(await tables.count(), 2);
    await tables.first().scrollIntoViewIfNeeded();
    await page.evaluate(() => document.fonts.ready);
    const tableLayout = await tables.evaluateAll(([prose, wide]) => {
      const wraps = (cell) => {
        const range = document.createRange();
        range.selectNodeContents(cell);
        return range.getBoundingClientRect().height > parseFloat(getComputedStyle(cell).lineHeight);
      };
      return {
        proseFits: prose.scrollWidth <= prose.clientWidth + 1,
        longCellsWrap: [...prose.querySelectorAll("tr > :last-child")].every(wraps),
        wideScrolls: wide.scrollWidth > wide.clientWidth + 1,
        wideCellsStayOnOneLine: [...wide.querySelectorAll("tbody td")].every((cell) => !wraps(cell)),
      };
    });
    assert.ok(tableLayout.proseFits, "Long table cells must not stretch a two-column table beyond the chat");
    assert.ok(tableLayout.longCellsWrap, "Long headings, sentences, URLs, and inline code must wrap");
    assert.ok(tableLayout.wideScrolls, "Wide tables must retain horizontal scrolling");
    assert.ok(tableLayout.wideCellsStayOnOneLine, "Wide tables must not squeeze ordinary values into narrow columns");
    await page.screenshot({ path: join(artifacts, `markdown-tables-${viewport.width}.png`) });
    console.log(`PASS: ${viewport.width}px wrapping long table cells and scrolling wide tables`);
    assert.equal(await finalMessage.locator("[data-thinking-block]").getByRole("button", { name: /^Thinking/ }).count(), 0);
    assert.equal(await finalMessage.getByText("test/E2E Model", { exact: true }).count(), 1);
    assert.equal(thinkingRequests.length, 0);
    for (let index = 0; index < processGroupCount; index++) await processDetails.nth(index).click();
    assert.equal(await thinking.count(), 3);
    assert.equal(await thinking.last().getAttribute("aria-label"), "Thinking: E2E final reasoning");
    assert.equal(thinkingRequests.length, 0);
    for (const [index, text] of ["Intermediate thinking details.", "Follow-up thinking details.", "Final thinking details."].entries()) {
      await thinking.nth(index).click();
      await page.getByText(text, { exact: false }).waitFor();
    }
    assert.equal(thinkingRequests.length, 3);
    // 过程详情分成多组后不再共用一个容器：按整段对话的顺序核对时间线。
    const processText = await page.locator("[data-chat-scroll-container]").innerText();
    assert.ok(processText.indexOf("E2E intermediate reasoning") < processText.indexOf("echo E2E tool output"));
    assert.ok(processText.indexOf("echo E2E tool output") < processText.indexOf("E2E follow-up reasoning"));
    assert.ok(processText.indexOf("E2E follow-up reasoning") < processText.indexOf("E2E process note"));
    assert.ok(processText.indexOf("E2E process note") < processText.indexOf("E2E final reasoning"));
    assert.equal(processText.split("E2E final reasoning").length - 1, 1);
    assert.ok(!(await finalMessage.last().innerText()).includes("E2E final reasoning"));
    await page.getByText("echo E2E tool output", { exact: true }).waitFor();
    await page.getByRole("button", { name: /bash.*echo E2E tool output/ }).click();
    await page.getByText("E2E tool output", { exact: true }).waitFor();
    await page.goto(`${base}/?session=${COMPACTED}`, { waitUntil: "domcontentloaded" });
    const heading = page.getByRole("heading", { name: "E2E compacted heading", exact: true });
    await heading.waitFor({ state: "attached" });
    if (viewport.width > 600) {
      const chatScroll = page.locator("[data-chat-scroll-container]");
      assert.equal(await chatScroll.count(), 1, "Expected one stable chat scroll container");
      // 压缩后的首屏一条提问都没加载（问句在压缩卡片上方）：导航条仍要在，只剩「更早的轮次」占位；
      // 大纲只列用户提问，压缩卡片不再算一轮。
      await page.locator("[data-minimap-earlier]").waitFor({ state: "attached" });
      assert.equal(await page.locator("[data-minimap-node-index]").count(), 0);
      const pill = page.locator("[data-minimap-pill]");
      const rect = await pill.boundingBox();
      assert.ok(rect);
      await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
      const preview = page.locator("[data-minimap-preview-box]");
      const earlierTurn = preview.getByRole("button", { name: "E2E prompt outside the compacted page", exact: true });
      await earlierTurn.waitFor();
      await earlierTurn.click();
      // 这一轮在压缩卡片处结束（压缩本身是一个未列的合成轮次），所以大纲里只有提问、没有答复摘要；
      // 「跳到对话」仍在，能把这一轮带进正文。
      assert.equal(await preview.locator("[data-minimap-outline-entry]").count(), 1);
      await preview.getByRole("button", { name: "Jump to chat", exact: true }).waitFor();
      await page.screenshot({ path: join(artifacts, "compaction-minimap.png") });

      // 展开的文件浏览器是覆盖列表的浮层（不把列表顶上去），底部的会话行会被它盖住、
      // 点击遭拦截：这些用例只关心会话切换与阅读位置，先收起它再点。
      const clickSidebarRow = async (sessionId) => {
        const openExplorer = page.locator(".sidebar-explorer-section.is-open");
        const wasOpen = await openExplorer.count() > 0;
        if (wasOpen) await openExplorer.locator(".sidebar-explorer-toggle").click();
        // 会话悬停提示包含时间、条数等元信息，不能再用整段 title 精确定位。
        await page.locator(`[data-session-row][data-session-id="${sessionId}"]`).click();
        // 文件浏览器是全局偏好（localStorage）：收起只是为了点到底部行，点完恢复原状态，
        // 后面的文件面板用例才不会拿到一个被收起的文件树。
        if (wasOpen) await page.locator(".sidebar-explorer-toggle").click();
      };
      const selectSession = async (sessionId, entryId) => {
        await clickSidebarRow(sessionId);
        await page.locator(`[data-entry-id="${entryId}"]:not([data-message-role])`).waitFor({ state: "visible" });
      };
      const readingOffset = async (target) => {
        const [targetBox, scrollBox] = await Promise.all([target.boundingBox(), chatScroll.boundingBox()]);
        assert.ok(targetBox && scrollBox, "Reading target and chat scroller must be visible");
        return targetBox.y - scrollBox.y;
      };
      const captureReadingAnchor = async () => {
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
          const anchor = await page.locator("[data-entry-id]:not([data-message-role])").evaluateAll((elements) => {
            const scroll = document.querySelector("[data-chat-scroll-container]");
            if (!scroll) return null;
            const viewportTop = scroll.getBoundingClientRect().top;
            const candidates = elements.filter((element) => scroll.contains(element) && element instanceof HTMLElement && element.offsetHeight > 0);
            let candidate = candidates[0];
            for (const element of candidates) {
              if (element.getBoundingClientRect().top > viewportTop) break;
              candidate = element;
            }
            return candidate instanceof HTMLElement ? {
              entryId: candidate.dataset.entryId,
              offset: candidate.getBoundingClientRect().top - viewportTop,
            } : null;
          });
          if (anchor?.entryId) return anchor;
          // 虚拟窗口提交期间可能短暂没有已挂载的消息节点。
          await delay(50);
        }
        assert.fail("Reading position must have an entry anchor");
      };
      const positionForReading = async (target) => {
        const offset = await readingOffset(target);
        await chatScroll.evaluate((element, delta) => { element.scrollTop += delta; }, offset - 120);
        return readingOffset(target);
      };
      await selectSession(LONG, "e4999");
      const olderMessage = page.locator('[data-entry-id="e4949"]:not([data-message-role])');
      // 旧页可能已从这次页面内的历史快照恢复，按目标消息是否已挂载来决定要不要再分页。
      if (await olderMessage.count() === 0) await triggerOlderPage(new Set());
      await olderMessage.waitFor({ state: "visible" });
      await positionForReading(olderMessage);
      await selectSession(RICH, "user");
      // 一轮的过程详情按正文段落分成多组，这里只关心「折叠状态在重新挂载后回到默认」。
      const process = page.getByRole("button", { name: /process details/i }).first();
      await process.click();
      const answerHeading = page.getByRole("heading", { name: "E2E reading position", exact: true });
      await positionForReading(answerHeading);
      await clickSidebarRow(LONG);
      const restoredOlderAnchor = await captureReadingAnchor();
      assert.ok(restoredOlderAnchor.entryId, "Returning to older history must keep rendered entries available");
      await selectSession(RICH, "user");
      assert.equal(await process.getAttribute("aria-expanded"), "false");
      const restoredAnswerOffset = await readingOffset(answerHeading);
      const restoredScrollBox = await chatScroll.boundingBox();
      assert.ok(restoredScrollBox && restoredAnswerOffset >= 0 && restoredAnswerOffset < restoredScrollBox.height,
        "Collapsing process details on remount must keep the answer visible");

      // Hold pagination until a different branch has loaded, exercising effect cancellation.
      let releaseHistory;
      const historyGate = new Promise((resolve) => { releaseHistory = resolve; });
      const contextRoute = `**/api/sessions/${LONG}/context?*`;
      await page.route(contextRoute, async (route) => {
        const query = new URL(route.request().url()).searchParams;
        if (query.has("through") || query.has("before")) await historyGate;
        await route.continue().catch(() => {});
      });
      // Context loading is real; avoid starting an agent just to persist the test branch.
      const agentRoute = `**/api/agent/${LONG}`;
      await page.route(agentRoute, (route) => route.fulfill({ json: {} }));
      try {
        // 此分支专测未缓存窗口的分页取消；先清掉刚才验证过的历史快照。
        await page.evaluate((id) => globalThis.__piSessionViewCache?.delete(id), LONG);
        // 阅读锚点支持直接跳转，普通向上翻页仍走 before。两种请求都必须在切分支时失效。
        const pendingHistory = page.waitForRequest((request) => {
          const url = new URL(request.url());
          return url.pathname === `/api/sessions/${LONG}/context` && (url.searchParams.has("through") || url.searchParams.has("before"));
        });
        await clickSidebarRow(LONG);
        // 前面的阅读位置测试可能留下末尾锚点；显式滚到顶部，确保本用例确实发起被闸住的旧页请求。
        await page.locator('[data-entry-id="e4999"]:not([data-message-role])').waitFor({ state: "attached" });
        await chatScroll.evaluate((element) => { element.scrollTop = 0; });
        await pendingHistory;
        await page.getByRole("button", { name: "Branches", exact: true }).click();
        await page.getByText("E2E alternate history branch", { exact: true }).click();
        await page.locator("[data-entry-id='alternate']:not([data-message-role])").waitFor({ state: "visible" });
        await page.screenshot({ path: join(artifacts, "scroll-restore-branch.png") });
      } finally {
        releaseHistory();
        await page.unroute(contextRoute);
        await page.unroute(agentRoute);
      }
      console.log("PASS: session history availability, collapsed process details, and cancelled branch restoration");
      await page.goto(`${base}/?session=${COMPACTED}`, { waitUntil: "domcontentloaded" });
      await heading.waitFor({ state: "visible" });
    }
    await page.goto(`${base}/?session=${RICH}`, { waitUntil: "domcontentloaded" });
    await page.locator(".markdown-code-block pre").filter({ hasText: "console.log('E2E code');" }).waitFor();
    // 行内代码和列表围栏均不得吞掉后续公式，围栏内的转义字符必须原样保留。
    await page.locator('.katex annotation').filter({ hasText: /^z\+w$/ }).first().waitFor({ state: 'attached' });
    assert.deepEqual(await page.locator('.katex annotation').allTextContents(), ['x+y', 'z+w']);
    await page.locator('pre').filter({ hasText: '\\(raw\\)' }).first().waitFor({ state: 'attached' });
    console.log(`PASS: ${viewport.width}px Markdown code spans, list fences and math`);
    await checkFilePanel(page, previewFile);
    if (viewport.width > 640) await checkFileEditing(page, editingFiles);
    await checkExtensionDialogs(page, artifacts, viewport.width);
    await checkExtensionDialogSizing(page, viewport.width);
    // 扩展场景会留下完成通知；设置场景从干净页面开始，避免移动端通知遮住侧栏按钮。
    await page.goto(`${base}/?session=${RICH}`, { waitUntil: "domcontentloaded" });
    await page.locator(".markdown-code-block pre").filter({ hasText: "console.log('E2E code');" }).waitFor();
    if (viewport.width > 600) {
      await checkChatAppearance(page);
      await page.setViewportSize(viewport);
      // Returning from the mobile breakpoint restores the desktop sidebar preference in an effect.
      // Wait until that state stops changing before deciding: a click landing in the same frame as the
      // restore flips the just-restored sidebar closed again and the toggle then reads as an ordinary
      // close, so the toggle would never become actionable for the rest of the run.
      const sidebarContainer = page.locator(".sidebar-container");
      let previousSidebarClass = null;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const currentSidebarClass = await sidebarContainer.getAttribute("class").catch(() => null);
        if (currentSidebarClass && currentSidebarClass === previousSidebarClass) break;
        previousSidebarClass = currentSidebarClass;
        await page.waitForTimeout(50);
      }
      const hideSidebar = page.getByRole("button", { name: "Hide sidebar", exact: true });
      const showSidebar = page.getByRole("button", { name: "Show sidebar", exact: true });
      await hideSidebar.or(showSidebar).waitFor({ state: "visible" });
      // 恢复 effect 仍可能落在可见性检查与 click 之间；只在目标状态已达成时接受按钮消失。
      for (let attempt = 0; attempt < 4 && !await hideSidebar.isVisible(); attempt++) {
        try {
          await showSidebar.click({ timeout: 1000 });
        } catch (error) {
          if (!await hideSidebar.isVisible()) throw error;
        }
      }
      await hideSidebar.waitFor({ state: "visible" });
      await checkModelDiscovery(page);
    }
    await checkModelContext(page);
    await page.goto(`${base}/?session=${CODE_BACKGROUND}`, { waitUntil: "domcontentloaded" });
    await page.locator(".markdown-code-block pre").waitFor();
    await checkCodeBackground(page);
    await checkTaskReturns(page, { base, sessionId: TASK_RETURNS, artifacts });
    await checkTaskReturnRegressions(page, { base, sessionId: TASK_RETURN_REGRESSIONS, otherSessionId: TASK_RETURNS });
    await checkComposerFocus(page, { base, sessionId: RICH });
    await checkComposerFastTyping(page, { base, sessionId: RICH });
    if (viewport.width > 600) {
      await page.goto(`${base}/?session=${BRANCH}`, { waitUntil: "domcontentloaded" });
      const showSidebar = page.getByRole("button", { name: "Show sidebar", exact: true });
      if (await showSidebar.isVisible()) await showSidebar.click();
      await page.getByRole("button", { name: "Search conversations", exact: true }).click();
      await page.getByRole("searchbox", { name: "Search all conversations..." }).fill("unique cooling");
      await page.getByRole("button", { name: /Side chat of Render/ }).click();
      await page.locator("#file-panel [data-entry-id='side-question']").first().waitFor({ state: "visible" });
      await page.waitForURL((url) => url.searchParams.get("session") === RICH);
      console.log("PASS: a multi-term side chat result opens the parent and reveals the hit in the panel");
      await page.getByRole("searchbox", { name: "Search all conversations..." }).fill("archived alloy");
      await page.getByRole("button", { name: /Side chat of Render.*archived alloy/ }).click();
      const sidePanel = page.locator("#file-panel");
      await sidePanel.getByText("The archived alloy recommendation is ready.", { exact: true }).waitFor();
      assert.equal(await sidePanel.getByText(sideQuestion, { exact: true }).count(), 0);
      assert.equal((await api(`/api/sessions/${SIDE}/context`)).leafId, "side-old-hit");
      console.log("PASS: a side chat search opens the inactive branch and reveals the matched block");
    }
    assert.deepEqual(errors, [], `Browser errors at width ${viewport.width}`);
    console.log(`PASS: ${viewport.width}px browser pagination, branch, markdown, code, tool call, and compaction navigation`);
    await context.tracing.stop();
    await context.close();
    context = undefined;
    page = undefined;
  }
  if (!taskReturnsOnly && !process.argv.includes("--skip-layout")) await checkResponsiveLayout(browser, { base, agentDir, project, artifacts });
} catch (error) {
  console.error(error);
  process.exitCode = 1;
  if (page) await page.screenshot({ path: join(artifacts, "failure.png") }).catch(() => {});
  if (context) await context.tracing.stop({ path: join(artifacts, "trace.zip") }).catch(() => {});
} finally {
  await browser?.close().catch(() => {});
  if (server && server.exitCode === null && server.signalCode === null) {
    server.kill("SIGTERM");
    const forceKill = setTimeout(() => server.kill("SIGKILL"), 10_000);
    await serverExited;
    clearTimeout(forceKill);
  }
  serverLog.end();
  // 排查时可以保留临时目录（E2E_KEEP_AGENT_DIR=1），失败现场才能手工复现。
  if (process.env.E2E_KEEP_AGENT_DIR === "1") console.log("E2E_AGENT_DIR", agentDir);
  else rmSync(agentDir, { recursive: true, force: true });
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
