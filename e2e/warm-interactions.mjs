// E2E_SERVER_MODE=start E2E_BROWSER_CHANNEL=chrome node e2e/performance-loading.mjs --interactions
import assert from "node:assert/strict";

export async function measureInteractions(page, base, ids) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const input = page.locator(".chat-input-textarea").first();
  const menu = page.locator(".slash-palette");
  // 首次注册 Service Worker 可能重载页面，每次导航都要重新安装计时监听。
  await page.addInitScript(() => {
    performance.setResourceTimingBufferSize(5000);
    for (const type of ["click", "input", "keydown"]) {
      document.addEventListener(type, () => { window.interactionStart = performance.now(); }, true);
    }
  });
  await page.goto(`${base}/?session=${ids[0]}`);
  await page.getByText("首屏纯文本性能夹具", { exact: true }).waitFor();
  await input.waitFor();
  const samples = {};
  const record = async (name, selector, text = "") => {
    const handle = await page.waitForFunction(({ selector, text }) => {
      const node = [...document.querySelectorAll(selector)].find(el => el.textContent.includes(text) && el.getClientRects().length);
      if (!node) return false;
      const start = window.interactionStart;
      const api = performance.getEntriesByType("resource").filter(e => e.startTime >= start && /\/(context|skills|agent\/[^/?]+)(\?|$)/.test(e.name));
      return { ms: Math.round(performance.now() - start), api: api.map(e => [new URL(e.name).pathname.split("/").pop(), Math.round(e.duration)]) };
    }, { selector, text });
    const sample = await handle.jsonValue();
    await handle.dispose();
    assert.ok(Number.isFinite(sample.ms) && sample.ms >= 0, `${name} 缺少本次操作的计时起点`);
    (samples[name] ??= []).push(sample.ms);
    console.log(name, JSON.stringify(sample));
  };
  let skillReads = 0;
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/api/skills") skillReads++;
  });
  const slash = async (name) => {
    await input.click();
    await input.press("/");
    await record(`${name}-builtin`, ".slash-palette button", "/compact");
    await record(`${name}-custom`, ".slash-palette button", "/warmcheck");
    await menu.getByText("/skill:warm-0", { exact: true }).waitFor({ state: "attached" });
    await input.fill("");
    await menu.waitFor({ state: "hidden" });
  };
  const fresh = async () => {
    const button = page.locator('#session-sidebar button[aria-label$="新建会话"][aria-label^="在 "]').first();
    await button.evaluate(el => el.click());
    await record("new-composer", ".chat-main-pane.items-center .chat-input-textarea");
  };
  for (let i = 0; i < 10; i++) {
    const index = (i + 1) % 2;
    await page.locator(`#session-sidebar [data-session-id="${ids[index]}"]`).first().click();
    await record("switch", "[data-chat-scroll-container] .markdown-body", index ? "公式性能夹具" : "首屏纯文本性能夹具");
  }
  // 快速切换测试结束后等输入框可交互，避免把上一次导航恢复焦点算进键入。
  await page.waitForFunction(() => document.querySelector('.chat-input-textarea:not(:disabled)') && !document.querySelector('[role="dialog"]'));
  for (let i = 0; i < 5; i++) await slash("existing");
  for (let i = 0; i < 6; i++) {
    await fresh();
    if (i % 2) await slash("fresh");
    await input.fill(`warm interaction ${i}`);
    await input.press("Enter");
    await record(i % 2 ? "first-after-slash" : "first", "[data-chat-scroll-container] .markdown-body", `Warm reply ${i}.`);
    await page.getByRole("button", { name: "发送", exact: true }).waitFor();
    assert.equal(await input.inputValue(), "");
  }
  // 快速选完就发送时不扫描，停留查看时仍能拿到并重读最新标记。
  assert.equal(skillReads, 0, "快速收起的菜单不应触发整目录技能扫描");
  for (let index = 0; index < 2; index++) {
    const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === "/api/skills");
    await input.click();
    await input.press("/");
    assert.ok((await refreshed).ok());
    await input.fill("");
    await menu.waitFor({ state: "hidden" });
  }
  assert.equal(skillReads, 2);
  assert.deepEqual(errors, []);
  console.log("WARM_SAMPLES", JSON.stringify(samples));
}
