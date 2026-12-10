import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const chatWindowSource = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const flyoutSource = await readFile(new URL("./AskInputFlyout.tsx", import.meta.url), "utf8");
const questionnaireSource = await readFile(new URL("./AskQuestionnaire.tsx", import.meta.url), "utf8");
const askDialogSource = await readFile(new URL("./AskDialog.tsx", import.meta.url), "utf8");
const extensionCardSource = await readFile(new URL("./ExtensionCard.tsx", import.meta.url), "utf8");
const globalStyles = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
const agentSessionSource = await readFile(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8");

test("multi-question ask supports previous navigation and final review", () => {
  assert.match(questionnaireSource, /chat\.askPrevious/);
  assert.match(questionnaireSource, /chat\.askReview/);
  assert.match(questionnaireSource, /answers\.some\(\(answer, index\) => !isAnswerComplete\(answer, index\)\)/);
  // 复核页的提交走 submitAnswers：它要等提交结果再决定是否清掉本地草稿。
  assert.match(questionnaireSource, /submitAnswers\(answers as AskQuestionnaireAnswer\[\]\)/);
});

test("单问题结构化 ask 保留问题、描述和预览换行", () => {
  assert.match(agentSessionSource, /questions\.length < 1/);
  assert.doesNotMatch(agentSessionSource, /questions\.length < 2/);
  assert.match(questionnaireSource, /<small>\{option\.description\}<\/small>/);
  assert.match(questionnaireSource, /option\.preview && <pre>\{normalizeAskQuestionnairePreview\(option\.preview\)\}<\/pre>/);
  assert.match(globalStyles, /\.ask-questionnaire-body h2\s*\{[\s\S]*?white-space: pre-wrap/);
  assert.match(globalStyles, /\.ask-questionnaire-options pre\s*\{[\s\S]*?white-space: pre-wrap/);
});

test("ask flyout supports collapse and preserves transcript scrolling", () => {
  assert.match(flyoutSource, /className="ask-input-flyout"/);
  // 卡片本体由 ChatWindow 组装后作为 children 传给浮层：同一条浮层承载 ask 与扩展请求。
  assert.match(chatWindowSource, /<AskQuestionnaire/);
  assert.match(chatWindowSource, /<AskInputFlyout[\s\S]*?\{askFlyoutCard\}/);
  assert.match(extensionCardSource, /className="ask-questionnaire/);
  assert.doesNotMatch(chatWindowSource, /ask-questionnaire-backdrop/);
  const chatRule = globalStyles.slice(globalStyles.indexOf(".chat-window {"), globalStyles.indexOf(".ask-input-flyout {"));
  assert.ok(chatRule.includes("--ask-max-height: min(620px, var(--ask-available-height,"));
  assert.ok(chatRule.includes("--ask-gap: 8px;"));
  assert.ok(chatRule.includes("--ask-collapsed-height: 44px"));
  assert.match(globalStyles, /\.ask-input-flyout\s*\{[\s\S]*?bottom: calc\(100% \+ var\(--ask-gap\)\);[\s\S]*?pointer-events: none/);
  assert.match(globalStyles, /\.ask-input-flyout-content\s*\{[\s\S]*?pointer-events: auto/);
  assert.match(questionnaireSource, /className="ask-collapse-button"[\s\S]*?chat\.askCollapse/);
  assert.match(flyoutSource, /className="ask-collapsed-bar"[\s\S]*?chat\.askExpand/);
  assert.match(chatWindowSource, /className=\{`[^`]*flex-1[^`]*chat-scroll-ask-reserve/);
  assert.match(chatWindowSource, /<AskInputFlyout/);
  assert.doesNotMatch(chatWindowSource, /askCollapseState|askCollapsed/);
  assert.match(globalStyles, /\.chat-scroll-ask-reserve\s*\{[\s\S]*?padding-bottom: calc\(var\(--ask-max-height\) \+ var\(--ask-gap\)\)/);
  assert.match(globalStyles, /\.chat-window:has\(\.ask-input-flyout-content\.is-collapsed\) \.chat-scroll-ask-reserve\s*\{[\s\S]*?padding-bottom: calc\(var\(--ask-collapsed-height\) \+ var\(--ask-gap\)\)/);
  assert.ok(globalStyles.includes("--ask-max-height: min(560px, var(--ask-available-height, calc(var(--app-viewport-height, 100dvh) - 130px)))"));
  // 选择弹窗与扩展请求共用 ask 卡：折叠按钮来自同一个外壳。
  assert.match(askDialogSource, /onCollapse=\{onCollapse\}/);
  assert.match(extensionCardSource, /className="ask-collapse-button"[\s\S]*?chat\.askCollapse/);
  assert.match(globalStyles, /\.ask-questionnaire\s*\{[\s\S]*?max-height: var\(--ask-max-height\)/);
  assert.doesNotMatch(globalStyles, /\.ask-questionnaire-backdrop/);
});

test("ask 顶部导航与折叠按钮使用同一布局行", () => {
  assert.match(questionnaireSource, /className="ask-questionnaire-header"[\s\S]*?className="ask-questionnaire-tabs"[\s\S]*?className="ask-collapse-button"/);
  assert.match(globalStyles, /\.ask-questionnaire-header\s*\{[\s\S]*?display: flex;[\s\S]*?align-items: center/);
  assert.match(globalStyles, /\.ask-questionnaire-tabs button\s*\{[\s\S]*?display: inline-flex;[\s\S]*?align-items: center;[\s\S]*?line-height: 18px/);
  assert.match(globalStyles, /\.ask-questionnaire-heading small\s*\{[\s\S]*?flex-shrink: 0/);
});

test("ask 浮层水平边距与内容宽度和输入框对齐", () => {
  assert.match(flyoutSource, /style=\{\{\s*paddingLeft:\s*isMobile \? 16 : 52\s*\}\}/);
  assert.match(globalStyles, /\.ask-input-flyout\s*\{[\s\S]*?padding-right: 16px;/);
  assert.match(globalStyles, /\.ask-input-flyout-content\s*\{[\s\S]*?max-width: var\(--chat-content-max-width, 820px\);/);
  assert.match(globalStyles, /@media \(max-width: 640px\)\s*\{[\s\S]*?\.ask-input-flyout\s*\{\s*padding-left: 16px !important;\s*\}/);
});
