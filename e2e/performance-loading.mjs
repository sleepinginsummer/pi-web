// 在独立测试检出运行：E2E_BROWSER_CHANNEL=chrome node e2e/performance-loading.mjs。
import assert from "node:assert/strict";
import { openSidebarSettings } from "./sidebar-actions.mjs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { createWriteStream, readFileSync, statSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { gzipSync, brotliDecompressSync, gunzipSync } from "node:zlib";
import { chromium } from "playwright";
import { newContext } from "./browser-context.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const mode = process.env.E2E_SERVER_MODE || "dev";
assert.ok(mode === "dev" || mode === "start");
assert.ok(mode !== "dev" || !existsSync(join(root, ".next/dev/lock")), "请使用没有开发服务占用的独立检出");
const artifacts = mkdtempSync(join(tmpdir(), "pi-web-performance-e2e-"));
const agentDir = join(artifacts, "agent");
const project = join(artifacts, "project");
const sessionDir = join(agentDir, "sessions", "test");
mkdirSync(sessionDir, { recursive: true });
mkdirSync(project);
writeFileSync(join(project, "preview.md"), "# 文件预览夹具\n\n<kbd>File Enter</kbd>\n\n$x^2$\n");
// 使用真实未信任项目文件；只读列出禁用的测试服务器，不执行或批准任何项目配置。
const interactions = process.argv.includes("--interactions");
if (!interactions) {
  mkdirSync(join(project, ".pi"));
  writeFileSync(join(project, ".pi", "mcp.json"), JSON.stringify({ mcpServers: Object.fromEntries(
    Array.from({ length: 50 }, (_, index) => ["trust-fixture-" + index, { command: "node", args: ["--version"], enabled: false }]),
  ) }));
}
console.log("Artifacts:", artifacts);
const ids = ["00000000-0000-4000-8000-000000000101", "00000000-0000-4000-8000-000000000102"];
const timestamp = "2026-12-08T00:00:00.000Z";
for (const [index, id] of ids.entries()) {
  const content = index === 0 ? "首屏纯文本性能夹具" : "公式性能夹具 $x^2$\n\n```math\ny^2\n```\n\n\\(z^2\\)\n\n<kbd>Enter</kbd>\n\n[性能文件](preview.md)";
  const entries = [
    { type: "session", version: 3, id, timestamp, cwd: project },
    { type: "session_info", id: "name", parentId: null, timestamp, name: index === 0 ? "普通会话" : "公式会话" },
    { type: "message", id: "user", parentId: "name", timestamp, message: { role: "user", content: "性能回归", timestamp: 1 } },
    { type: "message", id: "answer", parentId: "user", timestamp, message: {
      role: "assistant", content: [{ type: "text", text: content }], timestamp: 2,
      ...(interactions ? {
        provider: "layout-fixture", model: "layout-model", api: "openai-completions", stopReason: "stop",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      } : {}),
    } },
  ];
  writeFileSync(join(sessionDir, `2026-12-08T00-00-00-000Z_${id}.jsonl`), entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}
// 日常操作单独采样，避免首屏资源检查与模型初始化互相干扰。
let model;
if (interactions) {
  const { startLayoutModel } = await import("./responsive-layout.mjs");
  model = await startLayoutModel(agentDir);
  mkdirSync(join(agentDir, "prompts"));
  writeFileSync(join(agentDir, "prompts", "warmcheck.md"), "本地测试命令");
  for (let i = 0; i < 50; i++) {
    const name = `warm-${i}`;
    const dir = join(agentDir, "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: 本地技能 ${i}\n---\n测试`);
  }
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
  env: { ...process.env, ...(interactions ? { HOME: artifacts, USERPROFILE: artifacts } : {}), NODE_ENV: mode === "dev" ? "development" : "production", PI_CODING_AGENT_DIR: agentDir, PI_WEB_PASSWORD: "", NEXT_TELEMETRY_DISABLED: "1" },
  stdio: ["ignore", "pipe", "pipe"],
});
server.stdout.pipe(log, { end: false });
server.stderr.pipe(log, { end: false });
const serverExited = once(server, "exit");
let browser;
let context;
let page;
function rawAsset(path, headers, method = "GET") {
  return new Promise((resolve, reject) => {
    const request = httpRequest(new URL(path, base), { headers, method }, (response) => {
      const parts = [];
      response.on("data", (part) => parts.push(part));
      response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(parts) }));
    });
    request.setTimeout(15_000, () => request.destroy(new Error("静态资源响应超时")));
    request.on("error", reject);
    request.end();
  });
}

async function checkBrotli() {
  const html = await (await fetch(base + "/")).text();
  const urls = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gi)].map((match) => match[1]);
  const sources = await Promise.all(urls.map(async (url) => ({ url, body: Buffer.from(await (await fetch(new URL(url, base), { headers: { "accept-encoding": "identity" } })).arrayBuffer()) })));
  const asset = sources.sort((left, right) => right.body.length - left.body.length)[0];
  assert.ok(asset?.body.length > 1024);
  const br = await rawAsset(asset.url, { "accept-encoding": "gzip, br" });
  assert.equal(br.status, 200);
  assert.equal(br.headers["content-encoding"], "br", JSON.stringify({ asset: asset.url, headers: br.headers, bodyBytes: br.body.length }));
  assert.match(br.headers["content-type"], /javascript/);
  assert.match(br.headers.vary, /Accept-Encoding/i);
  assert.match(br.headers["cache-control"], /immutable/);
  assert.deepEqual(brotliDecompressSync(br.body), asset.body);
  const gzip = await rawAsset(asset.url, { "accept-encoding": "br;q=0,gzip" });
  assert.equal(gzip.headers["content-encoding"], "gzip");
  assert.deepEqual(gunzipSync(gzip.body), asset.body);
  const head = await rawAsset(asset.url, { "accept-encoding": "br" }, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(head.headers["content-encoding"], "br");
  const conditional = await rawAsset(asset.url, { "accept-encoding": "br", "if-none-match": br.headers.etag });
  assert.equal(conditional.status, 304);
  assert.equal(conditional.body.length, 0);
  const range = await rawAsset(asset.url, { "accept-encoding": "br", range: "bytes=0-31" });
  assert.equal(range.status, 206);
  assert.equal(range.headers["content-encoding"], undefined);
  assert.deepEqual(range.body, asset.body.subarray(0, 32));
  const missing = await rawAsset("/_next/static/chunks/does-not-exist.js", { "accept-encoding": "br" });
  assert.equal(missing.status, 404);
  assert.notEqual(missing.headers["content-encoding"], "br");
  console.log("PASS: 生产 Brotli、gzip、HEAD、304、Range 与缺失资源", { originalBytes: asset.body.length, gzipBytes: gzip.body.length, brotliBytes: br.body.length });
}


async function checkUploadMemory() {
  assert.equal(process.platform, "linux", "上传峰值测量读取 Linux /proc");
  const encodedProject = project.split("/").filter(Boolean).map(encodeURIComponent).join("/");
  assert.equal((await fetch(base + "/api/files/" + encodedProject)).status, 200);
  const memory = () => {
    const status = readFileSync(`/proc/${server.pid}/status`, "utf8");
    return Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] || 0) * 1024;
  };
  const before = memory();
  let peak = before;
  const timer = setInterval(() => { peak = Math.max(peak, memory()); }, 20);
  const boundary = "pi-web-upload-memory-fixture";
  const prefix = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="synthetic-100MiB.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const suffix = Buffer.from(`\r\n--${boundary}--\r\n`);
  const bytes = 100 * 1024 * 1024;
  try {
    let request;
    const completed = new Promise((resolve, reject) => {
      request = httpRequest(new URL("/api/files/" + encodedProject, base), { method: "POST", headers: {
        origin: base, "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": prefix.length + bytes + suffix.length,
      } }, (response) => {
        response.resume();
        response.on("error", reject);
        response.on("end", () => resolve(response.statusCode));
      });
      request.setTimeout(60_000, () => request.destroy(new Error("上传测量超时")));
      request.on("error", reject);
    });
    request.write(prefix);
    const block = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < 100; i++) if (!request.write(block)) await once(request, "drain");
    request.end(suffix);
    assert.equal(await completed, 200, "100MiB 上传契约保持可用");
    peak = Math.max(peak, memory());
    assert.equal(statSync(join(project, "synthetic-100MiB.bin")).size, bytes);
    console.log("PASS: 100MiB 上传与隔离进程 RSS 峰值", { beforeBytes: before, peakBytes: peak, deltaBytes: peak - before });
  } finally {
    clearInterval(timer);
  }
}

async function checkFilePreview(page) {
  await page.getByRole("link", { name: "性能文件", exact: true }).click();
  const panel = page.locator("#file-panel");
  await panel.getByRole("tab", { name: "preview.md", exact: true, selected: true }).waitFor();
  const preview = panel.locator(".markdown-file-preview");
  await preview.getByRole("heading", { level: 1, name: "文件预览夹具", exact: true }).waitFor();
  await preview.locator("kbd").waitFor();
  assert.equal(await preview.locator("kbd").textContent(), "File Enter");
  await preview.locator(".katex").waitFor();
  await panel.getByRole("button", { name: "提及", exact: true }).click();
  assert.equal(await page.locator(".chat-input-textarea").inputValue(), "@preview.md ");
}

async function checkColdProjectTrust(page, trigger) {
  await trigger.click();
  const dialog = page.locator(".project-trust-dialog");
  await dialog.waitFor();
  await page.waitForFunction(() => document.querySelector(".project-trust-button.is-primary")?.disabled === false);
  const layout = await dialog.evaluate((element) => {
    const backdrop = element.parentElement;
    const body = element.querySelector(".project-trust-body");
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(backdrop);
    return { position: style.position, zIndex: style.zIndex, background: style.backgroundColor,
      overflow: getComputedStyle(body).overflowY, scrollHeight: body.scrollHeight, clientHeight: body.clientHeight,
      top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: innerWidth, height: innerHeight };
  });
  assert.equal(layout.position, "fixed", "未打开设置时，信任遮罩仍须固定定位");
  assert.equal(layout.zIndex, "1100");
  assert.notEqual(layout.background, "rgba(0, 0, 0, 0)");
  assert.equal(layout.overflow, "auto");
  assert.ok(layout.scrollHeight > layout.clientHeight, "长 MCP 列表在弹窗正文内滚动");
  assert.ok(layout.top >= 0 && layout.left >= 0 && layout.right <= layout.width && layout.bottom <= layout.height);
  await dialog.locator(".project-trust-body").evaluate((element) => { element.scrollTop = element.scrollHeight; });
  for (const button of await dialog.locator("button").all()) {
    const box = await button.boundingBox();
    assert.ok(box && box.y >= 0 && box.y + box.height <= layout.height, "操作按钮始终留在视口内");
  }
  // 只取消，不写 trust.json，也不触发项目资源加载。
  await dialog.locator(".project-trust-button:not(.is-primary)").click();
  await dialog.waitFor({ state: "detached" });
}

try {
  for (let attempt = 0; ; attempt++) {
    const readStarted = performance.now();
    const response = await fetch(base + "/api/sessions?summary=1").catch(() => null);
    if (response?.ok) {
      console.log("首次成功 /api/sessions 响应 ms:", Math.round(performance.now() - readStarted));
      break;
    }
    assert.ok(attempt < 120 && server.exitCode === null, "测试服务未能就绪");
    await delay(500);
  }
  // 将开发模式的路由冷编译从浏览器交互期限里移出去。
  await fetch(base + "/?session=" + ids[0]);
  if (mode === "start") await checkBrotli();
  if (process.argv.includes("--upload-memory")) await checkUploadMemory();
  await fetch(base + `/api/sessions/${ids[0]}/state`);
  if (interactions) {
    const { measureInteractions } = await import("./warm-interactions.mjs");
    browser = await chromium.launch(process.env.E2E_BROWSER_CHANNEL ? { channel: process.env.E2E_BROWSER_CHANNEL } : {});
    context = await newContext(browser, { viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    page = await context.newPage();
    await measureInteractions(page, base, ids);
  } else if (process.argv.includes("--assets-only")) {
    const html = await (await fetch(base + "/")).text();
    const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)].filter((match) => !/\bnomodule\b/i.test(match[1]))
      .map((match) => /\bsrc="([^"]+)"/.exec(match[1])?.[1]).filter(Boolean);
    const styles = [...html.matchAll(/<link\b([^>]*)>/gi)].filter((match) => /rel="stylesheet"/.test(match[1]))
      .map((match) => /\bhref="([^"]+)"/.exec(match[1])?.[1]).filter(Boolean);
    const loadAssets = async (urls) => Promise.all([...new Set(urls)].map(async (url) => {
      const response = await fetch(new URL(url, base));
      assert.equal(response.ok, true, url);
      return response.text();
    }));
    const [scriptSources, styleSources] = await Promise.all([loadAssets(scripts), loadAssets(styles)]);
    for (const marker of ["KaTeX parse error", "registerMarker(", "settings-general-section", "debug-panel-heading", "file-viewer-shell", "dev-server-viewer-empty", "bad indentation of a mapping entry"]) {
      assert.equal(scriptSources.some((source) => source.includes(marker)), false, marker);
    }
    assert.doesNotMatch(styleSources.join("\n"), /\.config-panel-root|\.xterm \.xterm-helpers/);
    const fontPreloads = [...html.matchAll(/<link\b([^>]*)>/gi)].filter((match) => /rel="preload"/.test(match[1]) && /as="font"/.test(match[1]));
    assert.equal(fontPreloads.length, 1, "首屏只预载 latin 字体");
    const bytes = (sources) => sources.reduce((total, source) => total + gzipSync(source).length, 0);
    console.log("PASS: 生产首屏静态依赖检查", { jsGzipBytes: bytes(scriptSources), cssGzipBytes: bytes(styleSources), scripts: scripts.length });
  } else {
  browser = await chromium.launch(process.env.E2E_BROWSER_CHANNEL ? { channel: process.env.E2E_BROWSER_CHANNEL } : {});
  context = await newContext(browser, { viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const errors = [];
  const resources = [];
  const scriptBodies = new Map();
  const captureScriptBody = (response) => {
    // 重定向及 304 没有正文，保留已有快照，仅统计最终脚本响应。
    if (response.status() >= 300 && response.status() < 400) return;
    if (response.request().resourceType() !== "script") return;
    const url = new URL(response.url());
    // Chrome 偶尔在脚本加载成功后就释放响应体。只允许从同源生产静态目录
    // 按原 URL 补读内容带版本的文件，浏览器请求失败和动态脚本读取失败仍报错。
    const body = response.text().catch(async (error) => {
      if (mode !== "start" || response.status() !== 200 || url.origin !== base
        || !url.pathname.startsWith("/_next/static/chunks/") || !error.message.includes("Network.getResponseBody")) {
        throw error;
      }
      console.warn("Chrome 未保留脚本响应，按构建 URL 补读", url.pathname);
      const asset = await fetch(url, { redirect: "error" });
      assert.equal(asset.status, 200, url.pathname);
      return asset.text();
    });
    scriptBodies.set(response.url(), body.catch((error) => {
      errors.push(`读取脚本响应失败（${url.pathname}）：${error.message}`);
      return "";
    }));
  };
  page.on("response", captureScriptBody);
  const polls = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    resources.push(request.url());
    if (/\/api\/(?:servers|scheduled-tasks|background-commands)[?]/.test(request.url())) polls.push(request.url());
  });
  await page.goto(base + "/?session=" + ids[0]);
  await page.getByText("首屏纯文本性能夹具", { exact: true }).waitFor();
  assert.equal(await page.locator("html").getAttribute("lang"), "zh-CN");
  if (mode === "dev") {
    assert.deepEqual(resources.filter((url) => /(?:node_modules_.*(?:katex|xterm)|components_(?:TerminalPanel|SettingsPanel|DebugPanel|FileViewer|TeamBoardViewer|SubagentViewer|DevServerViewer)_|messages_en_)/i.test(url)), [], "普通首屏不请求可选功能模块");
  }
  await delay(1_000);
  // 只采首屏响应；先解绑，再等待当前批次，避免后续 reload 使悬空的 CDP 响应体失效。
  page.off("response", captureScriptBody);
  const initialScriptBodies = await Promise.all(scriptBodies.values());
  const initialScripts = initialScriptBodies.join("\n");
  console.log("首屏实际请求的 JS gzip 合计（重压估算）:", initialScriptBodies.reduce((bytes, source) => bytes + gzipSync(source).length, 0), "bytes");
  for (const marker of ["KaTeX parse error", "registerMarker(", "settings-general-section", "debug-panel-heading"]) {
    assert.equal(initialScripts.includes(marker), false, "普通首屏不下载可选实现：" + marker);
  }
  assert.doesNotMatch(initialScripts, /["']sidebar[.]show["']\s*:\s*["']Show sidebar/);
  assert.equal(resources.some((url) => url.includes("/polyfills-")), false, "现代浏览器不下载 nomodule polyfills");
  const initialPolls = polls.length;
  await delay(8_000);
  assert.equal(polls.length, initialPolls, "空活动列表不应仍按 4～6 秒重复轮询");
  const full = await (await fetch(base + "/api/sessions")).json();
  const targeted = await (await fetch(base + "/api/sessions?id=" + ids[0])).json();
  assert.deepEqual(targeted.sessions, full.sessions.filter((session) => session.id === ids[0]));
  await checkColdProjectTrust(page, page.locator(".top-bar-trust-pill"));
  await openSidebarSettings(page, "设置");
  await page.getByRole("slider", { name: "聊天内容宽度", exact: true }).waitFor();
  assert.equal(await page.locator(".settings-dialog-backdrop").evaluate((element) => getComputedStyle(element).position), "fixed");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "调试", exact: true }).click();
  await page.locator(".debug-panel").waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "打开工作区终端", exact: true }).click();
  await page.locator(".xterm-screen").waitFor();
  assert.equal(await page.locator(".xterm-helpers").evaluate((element) => getComputedStyle(element).position), "absolute");
  await page.locator(".terminal-status-dot.is-ready").waitFor();
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type("echo PERF_TERMINAL_READY");
  await page.keyboard.press("Enter");
  const showSidebar = page.getByRole("button", { name: "显示侧边栏", exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();
  // 在中文生产包上检查多选入口、二次确认及取消，保留会话供后续切换验证。
  const select = page.locator('.sidebar-panel-actions > button:first-child[aria-label="多选"]');
  const beforeSelection = page.url();
  await select.click();
  const checkbox = page.locator(`[data-session-row][data-session-id="${ids[1]}"] input[type="checkbox"]`);
  await checkbox.check();
  const batch = page.locator(".sidebar-batch");
  await batch.getByRole("button", { name: "删除", exact: true }).click();
  await batch.getByRole("alert").waitFor();
  assert.equal(await checkbox.isDisabled(), true);
  await batch.getByRole("button", { name: "取消", exact: true }).click();
  assert.equal(await checkbox.isChecked(), true);
  await select.click();
  await checkbox.waitFor({ state: "detached" });
  assert.equal(page.url(), beforeSelection, "勾选与取消不切换会话");
  console.log("PASS: 中文侧栏顶部多选、勾选会话和取消删除");
  await page.getByText("公式会话", { exact: true }).click();
  await page.locator(".markdown-body .katex").first().waitFor();
  assert.ok(await page.locator(".markdown-body .katex").count() >= 3, "行内、数学围栏和转义公式均完成渲染");
  const styled = await page.locator(".markdown-body .katex").first().evaluate((element) => getComputedStyle(element).fontFamily);
  assert.match(styled, /KaTeX/);
  await page.locator(".markdown-body kbd").waitFor();
  assert.equal(await page.locator(".markdown-body kbd").textContent(), "Enter");
  await page.reload();
  await page.locator(".markdown-body kbd").waitFor();
  await page.locator(".xterm-screen").waitFor();
  // 首次加载预览可能挂起渲染，恢复后仍须选中文件，不能被旧终端重新抢占。
  await checkFilePreview(page);
  const mobileContext = await newContext(browser, { viewport: { width: 390, height: 844 }, locale: "zh-CN" });
  try {
    const mobile = await mobileContext.newPage();
    mobile.on("pageerror", (error) => errors.push(error.message));
    await mobile.goto(base + "/?session=" + ids[1]);
    await mobile.locator(".markdown-body kbd").waitFor();
    await checkColdProjectTrust(mobile, mobile.locator('[data-mobile-trust-banner="true"]'));
    await mobile.getByRole("button", { name: "显示侧边栏", exact: true }).click();
    await openSidebarSettings(mobile, "设置");
    await mobile.getByRole("button", { name: "常规", exact: true }).click();
    await mobile.getByRole("slider", { name: "聊天内容宽度", exact: true }).waitFor();
    await mobile.locator(".settings-dialog-close").click();
    const sidebarBackdrop = mobile.locator(".sidebar-overlay-backdrop");
    if (await mobile.locator("#session-sidebar").evaluate((element) => element.classList.contains("sidebar-open"))) {
      await sidebarBackdrop.click({ position: { x: 385, y: 400 } });
      await mobile.locator("#session-sidebar.sidebar-closed").waitFor({ state: "attached" });
    }
    await checkFilePreview(mobile);
    assert.ok(await mobile.locator(".chat-input-textarea").isVisible());
  } finally {
    await mobileContext.close();
  }
  assert.deepEqual(errors, [], "延迟模块加载不能引入浏览器异常");
  console.log("PASS: 中文首屏、空闲轮询、单会话查询、设置、调试、终端和公式按需加载");
  }
} catch (error) {
  process.exitCode = 1;
  console.error(error);
  await page?.screenshot({ path: join(artifacts, "failure.png") }).catch(() => {});
} finally {
  await browser?.close().catch(() => {});
  model?.close();
  if (server.exitCode === null && server.signalCode === null) {
    server.kill("SIGTERM");
    const forceKill = setTimeout(() => server.kill("SIGKILL"), 10_000);
    await serverExited;
    clearTimeout(forceKill);
  }
  log.end();
}
