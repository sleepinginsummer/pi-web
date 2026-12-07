/**
 * 统一创建 e2e 用的浏览器上下文。
 *
 * 「开启完成任务通知」那条提示同样是 `role="dialog"`，还会盖住右下角的按钮（发送、Stop 等）。
 * 它什么时候出现取决于通知权限状态，本机不一定触发，但在别的机器上会让
 * `getByRole("dialog")` 命中两个元素、点击被它拦截。全部关上，用例就不用逐个绕。
 */
export async function newContext(browser, options) {
  const context = await browser.newContext(options);
  await context.addInitScript(() => {
    try {
      localStorage.setItem("pi-notification-prompt-dismissed", "true");
    } catch {
      // 隐私模式下写不进去：那条提示照旧可能出现，用例自己仍要能容忍。
    }
  });
  return context;
}
