import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const dialogSource = source.slice(source.indexOf("function ExtensionDialog"));
const customSource = source.slice(source.indexOf("function ExtensionCustomPanel"));
const askSource = await readFile(new URL("./AskDialog.tsx", import.meta.url), "utf8");
const cardSource = await readFile(new URL("./ExtensionCard.tsx", import.meta.url), "utf8");
const flyoutSource = await readFile(new URL("./AskInputFlyout.tsx", import.meta.url), "utf8");
const globalStyles = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");

/**
 * 扩展请求（确认 / 输入 / 编辑 / 终端式面板）和 ask 问卷走同一条浮层、同一套卡片样式：
 * 以前 confirm 是聊天区正中的覆盖层、custom 是另一个更宽的面板、select 又是自己的卡片，
 * 同一个插件换一种方法就换一张脸。
 */
test("extension prompts render in the composer flyout, not as an overlay in the chat region", () => {
  assert.match(
    source,
    /const askFlyoutCard = askQuestionnaire \?[\s\S]*?<AskQuestionnaire[\s\S]*?extensionDialog\?\.method === "select"[\s\S]*?<AskDialog[\s\S]*?pendingExtensionDialog \?[\s\S]*?<ExtensionDialog[\s\S]*?pendingCustomUi \?[\s\S]*?<ExtensionCustomPanel/,
  );
  assert.match(source, /<AskInputFlyout[\s\S]*?\{askFlyoutCard\}[\s\S]*?<\/AskInputFlyout>/);
  // 聊天区里不再有绝对定位的覆盖层与遮罩。
  assert.doesNotMatch(source, /function ExtensionRequestSheet/);
  assert.doesNotMatch(dialogSource, /position: "absolute"[\s\S]{0,80}inset: 0/);
  assert.doesNotMatch(customSource, /position: "absolute"[\s\S]{0,80}inset: 0/);
  assert.doesNotMatch(source, /z-\[100\]|zIndex: 100/);
  assert.doesNotMatch(customSource, /maxHeight: "min\(760px, 100%\)"/);
});

test("all four cards are the ask card shell", () => {
  assert.match(cardSource, /className=\{`ask-questionnaire/);
  assert.match(cardSource, /className="ask-questionnaire-header"/);
  assert.match(cardSource, /className=\{`ask-questionnaire-body/);
  assert.match(cardSource, /className="ask-questionnaire-actions"/);
  assert.match(askSource, /<ExtensionCard[\s\S]*?className="ask-questionnaire-options"/);
  assert.match(dialogSource, /<ExtensionCard[\s\S]*?className="ask-questionnaire-field"/);
  assert.match(customSource, /<ExtensionCard[\s\S]*?wide[\s\S]*?flushBody/);
});

test("collapse replaces the centered modal, cancel stays available", () => {
  // 折叠由外层浮层持有：卡片只请求收起，不再自己维护第二套折叠状态。
  assert.match(cardSource, /onCollapse/);
  assert.match(askSource, /onCollapse=\{onCollapse\}/);
  assert.match(dialogSource, /onCollapse=\{onCollapse\}/);
  assert.match(customSource, /onCollapse=\{onCollapse\}/);
  assert.doesNotMatch(dialogSource, /setCollapsed\(true\)/);
  assert.doesNotMatch(customSource, /setCollapsed\(true\)/);
  assert.match(dialogSource, /t\("chat\.cancel"\)/);
  assert.doesNotMatch(dialogSource, /chat\.extensionSkip/);
  // 提交/确认按钮沿用问卷底栏的主按钮样式。
  assert.match(dialogSource, /className="is-primary"/);
  assert.match(globalStyles, /\.ask-questionnaire-actions button\.is-primary\s*\{[\s\S]*?background: var\(--accent\)/);
});

test("renders extension confirmation and options as markdown", () => {
  assert.match(source, /import \{ MarkdownBody \} from "\.\/MarkdownBody"/);
  assert.match(dialogSource, /<MarkdownBody>\{stripAnsi\(request\.message\)\}<\/MarkdownBody>/);
  assert.match(askSource, /data-ask-option[\s\S]*?<span inert><MarkdownBody>\{stripAnsi\(option\)\}<\/MarkdownBody>/);
  assert.match(askSource, /querySelector<HTMLElement>\("\[data-ask-option\]"\)/);
});

test("titles keep pi's newlines and long text wraps instead of pushing the body away", () => {
  const body = dialogSource.slice(dialogSource.indexOf("<h2>"), dialogSource.indexOf("{request.method === \"input\""));
  assert.match(body, /<h2>\{stripAnsi\(request\.title\)\}<\/h2>/);
  assert.match(globalStyles, /\.ask-questionnaire-body h2\s*\{[\s\S]*?white-space: pre-wrap/);
  assert.match(globalStyles, /\.ask-questionnaire-body h2\s*\{[\s\S]*?overflow-wrap: anywhere/);
});

test("resets collapse state when a new extension request arrives", () => {
  assert.match(source, /<ExtensionDialog\s+key=\{pendingExtensionDialog\.id\}/);
  assert.match(source, /<ExtensionCustomPanel\s+key=\{pendingCustomUi\.id\}/);
  // 收起状态按请求 id 记在 ChatWindow：换一条请求就自然展开。
  assert.match(source, /const askFlyoutCollapsed = askFlyoutId !== null && collapsedAskId === askFlyoutId/);
  assert.match(source, /collapsed=\{askFlyoutCollapsed\}/);
});

test("倒计时与排队提示留在卡片头部", () => {
  const dialogHeader = dialogSource.slice(0, dialogSource.indexOf("<h2>"));
  assert.match(dialogHeader, /chat\.extensionExpiresIn/);
  assert.match(askSource, /chat\.extensionMoreWaiting/);
  assert.match(askSource, /chat\.extensionExpiresIn/);
  assert.match(flyoutSource, /chat\.extensionPending[\s\S]*?chat\.askExpand/);
});

test("custom panels keep their characters, keystrokes and phone keys", () => {
  // 终端式面板：字符画原样显示、隐藏 textarea 收键盘、手机上的方向键仍然在。
  assert.match(customSource, /<pre>/);
  assert.match(customSource, /renderAnsiLine\(line, `line-\$\{index\}`\)/);
  assert.match(customSource, /toTerminalKeyData\(event\)/);
  assert.match(customSource, /<TerminalExtraKeys /);
  assert.match(customSource, /className="extension-custom-panel"/);
  assert.match(globalStyles, /\.extension-card-terminal pre\s*\{[\s\S]*?white-space: pre/);
  // 扩展按自己量好的列数排版，卡片允许比输入框宽。
  assert.match(globalStyles, /\.ask-input-flyout-content:has\(\.ask-questionnaire\.is-wide\)\s*\{[\s\S]*?max-width: min\(1120px, 100%\)/);
});

test("the old width fitting and maximize button are gone", () => {
  // 卡片宽度跟随输入框一侧的浮层，不再按扩展正文测量后放大。
  assert.doesNotMatch(source, /extension-dialog-fit|fitExtensionDialogWidth|EXTENSION_DIALOG_BASE_WIDTH/);
  assert.doesNotMatch(dialogSource, /toggleFull|extensionMaximize|extensionRestoreSize|ExtensionSizeIcon/);
  assert.doesNotMatch(source, /localStorage|pi-extension-/);
});
