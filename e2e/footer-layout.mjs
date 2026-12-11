import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { chromium } from "playwright";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { MessageView } = await jiti.import("../components/MessageView.tsx");
// 与 MessageView 使用同一别名入口，避免 Windows 上两种路径写法生成两份上下文。
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

/** 历史回答带缓存、费用、耗时与日期：页脚在这几项同时出现时最宽。 */
const answer = {
  role: "assistant",
  provider: "magpie",
  model: "deepseek-flash",
  timestamp: Date.UTC(2026, 11, 12, 1, 0),
  durationMs: 5 * 60_000 + 6_000,
  stopReason: "stop",
  usage: {
    input: 1200,
    output: 307,
    cacheRead: 800,
    cacheWrite: 0,
    totalTokens: 2307,
    cost: { input: 0.000211, output: 0.000123, cacheRead: 0.00005, cacheWrite: 0, total: 0.000384 },
  },
  content: [{
    type: "text",
    text: "页脚窄屏验证：这一条回答带着缓存命中、费用、耗时和日期，是最宽的一组数字。",
  }],
};

const markup = renderToStaticMarkup(React.createElement(
  I18nProvider,
  null,
  // entryId + onFork 让页脚带上「复制 / 新会话」两个动作，和真实历史消息一致。
  React.createElement(MessageView, { message: answer, showTimestamp: true, modelNames: {}, entryId: "footer-layout", onFork() {} }),
));

/**
 * 窄屏（320–390px）下页脚不能把时间挤出聊天列：聊天滚动区是 overflow-x: hidden，
 * 溢出的部分会被直接裁掉。见 e2e/run.mjs 的响应式场景之外的单文件检查。
 */
export async function checkFooterLayout(page) {
  for (const width of [320, 360, 390, 430, 1280]) {
    const result = await page.evaluate(({ html, width }) => {
      const host = document.createElement("div");
      // 聊天列的实际可用宽度：视口减左右内边距。
      host.style.cssText = `position: fixed; top: 0; left: 0; width: ${width - 32}px; visibility: hidden; font-size: 14px; line-height: 1.5`;
      host.innerHTML = html;
      document.body.append(host);
      try {
        const message = host.querySelector(".assistant-message");
        const footer = message?.lastElementChild;
        const time = footer?.querySelector(".message-time");
        const hostRight = host.getBoundingClientRect().right;
        return {
          messageOverflow: message ? message.scrollWidth - message.clientWidth : null,
          footerOverflow: footer ? footer.scrollWidth - footer.clientWidth : null,
          timeRight: time ? Math.round(time.getBoundingClientRect().right) : null,
          hostRight: Math.round(hostRight),
          hasTime: !!time,
        };
      } finally {
        host.remove();
      }
    }, { html: markup, width });
    assert.ok(result.hasTime, `${width}px: 页脚应有时间`);
    assert.ok(result.messageOverflow <= 1, `${width}px: 助手消息横向溢出 ${result.messageOverflow}px`);
    assert.ok(result.footerOverflow <= 1, `${width}px: 页脚横向溢出 ${result.footerOverflow}px`);
    assert.ok(result.timeRight <= result.hostRight + 1, `${width}px: 时间被挤出聊天列（${result.timeRight} > ${result.hostRight}）`);
  }
  console.log("PASS: 窄屏页脚不横向溢出，时间留在聊天列内");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent('<body style="font-size:14px;line-height:1.5"></body>');
    await checkFooterLayout(page);
    await page.close();
  } finally {
    await browser.close();
  }
}
