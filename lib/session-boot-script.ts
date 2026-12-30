import { SESSION_ID_RE } from "./session-file-references-core";

// 浏览器解析 head 时即可开始请求。脚本不拼接用户输入，登录页和其他路由不读取会话。
export const SESSION_BOOT_SCRIPT = `(() => {
  if (location.pathname !== "/" || window.__piSessionBoot) return;
  const params = new URLSearchParams(location.search);
  const id = params.get("session");
  const requests = window.__piSessionBoot = new Map();
  function start(url) {
    const controller = new AbortController();
    const response = fetch(url, { cache: "no-store", signal: controller.signal }).catch(() => null);
    requests.set(url, { controller, response, started: Date.now() });
  }
  start("/api/sessions?summary=1");
  if (!params.get("cwd")?.trim() && id && ${SESSION_ID_RE}.test(id)) {
    start("/api/sessions/" + id + "/context?deferThinking=1&deferMedia=1&tail=50");
  }
  setTimeout(() => {
    for (const item of requests.values()) item.controller.abort();
    requests.clear();
    delete window.__piSessionBoot;
  }, 3000);
})();`;
