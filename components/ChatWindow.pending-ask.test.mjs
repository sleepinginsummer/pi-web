import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const chatWindowSource = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const questionnaireSource = await readFile(new URL("./AskQuestionnaire.tsx", import.meta.url), "utf8");
const askDialogSource = await readFile(new URL("./AskDialog.tsx", import.meta.url), "utf8");
const askFlyoutSource = await readFile(new URL("./AskInputFlyout.tsx", import.meta.url), "utf8");
const agentSessionSource = await readFile(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8");

/**
 * ask 问卷只依赖事件流（服务端按连接重放待处理交互），与 /context 的首屏加载无关。
 * 曾经它只在正常分支渲染，于是「切到一个正在等回答的会话」要等整页首屏落地才看得到
 * 弹窗；首屏失败（外部写入、500、断网）时更是只能刷新。这里钉住两个早退分支的行为。
 */
test("the ask flyout renders while the session's first paint is still loading", () => {
  const start = chatWindowSource.indexOf("const pendingAskSlot = askOnlyElement ? (");
  assert.ok(start > 0, "ask 浮层应由 askOnlyElement 统一派生");
  assert.match(chatWindowSource, /const askOnlyElement = askQuestionnaire \|\| extensionDialog\?\.method === "select" \? askDialogElement : null;/);

  const loadingBranch = chatWindowSource.slice(
    chatWindowSource.indexOf("if (loading) {"),
    chatWindowSource.indexOf("if (error) {"),
  );
  assert.match(loadingBranch, /\{pendingAskSlot\}/, "加载态必须挂上 ask 浮层");
  assert.match(loadingBranch, /chat-window/, "加载态保留面板结构，浮层才能定位");
});

test("a failed first paint keeps the ask unless answering would be refused", () => {
  const errorStart = chatWindowSource.indexOf("if (error) {");
  const errorBranch = chatWindowSource.slice(errorStart, chatWindowSource.indexOf("\n  return (", errorStart));
  // 外部写入时服务端会拒绝 extension_ui_response，挂出来只会变成答不了的死路。
  assert.match(errorBranch, /\{externalWriteBlocked \? null : pendingAskSlot\}/);
});

/**
 * 加载态与正常态是两棵树，浮层会在首屏落地那一刻重新挂载：卡片内部的输入（问卷选项、
 * 自定义答案正文、当前题号）必须跨这次挂载留住。首屏切换的行为由
 * e2e/extension-dialog.mjs 的「slow first paint」用例端到端验证，这里钉住实现形状。
 */
test("ask answers survive the remount between the loading and ready trees", () => {
  assert.match(questionnaireSource, /readAskDraft\(toolCallId\)\?\.page/, "问卷草稿带当前题号");
  assert.match(questionnaireSource, /\(\) => restoredPage\(questionnaire\.toolCallId, questionnaire\.questions\.length\)/);
  assert.match(questionnaireSource, /\(\) => restoredAnswers\(questionnaire\.toolCallId, questionnaire\.questions\)/, "初始状态从暂存恢复");
  assert.match(
    questionnaireSource,
    /setAnswers\(restoredAnswers\(questionnaire\.toolCallId, questionnaire\.questions\)\)/,
    "同一问卷被重新创建时也恢复，而不是清空",
  );
  assert.match(questionnaireSource, /writeAskDraft\(questionnaire\.toolCallId, \{ page, answers \}\)/);
});

test("a half-typed custom answer in the select dialog survives the same remount", () => {
  assert.match(askDialogSource, /useState\(\(\) => readAskDraft\(request\.id\)\?\.customText \?\? ""\)/);
  // 输入时写回草稿；重新挂载时从草稿恢复。
  assert.match(askDialogSource, /writeAskDraft\(request\.id, \{ customText: value \}\)/);
  assert.match(askDialogSource, /setCustomValue\(readAskDraft\(request\.id\)\?\.customText \?\? ""\)/);
  // 有草稿时别把焦点抢回第一个选项，否则接着敲的字会跑进选项而不是输入框。
  assert.match(askDialogSource, /if \(readAskDraft\(request\.id\)\?\.customText\) return;/);
});

test("focus and the collapsed state survive the remount too", () => {
  // 收起状态挂在 ChatWindow 上：浮层自己重挂载时会复位，父级不会。
  assert.match(chatWindowSource, /const \[collapsedAskId, setCollapsedAskId\] = useState<string \| null>\(null\)/);
  assert.match(chatWindowSource, /const askFlyoutCollapsed = askFlyoutId !== null && collapsedAskId === askFlyoutId/);
  assert.match(chatWindowSource, /onCollapsedChange=\{/);
  assert.doesNotMatch(askFlyoutSource, /useState\(\{ id: activeAskId, collapsed: false \}\)/);

  // 正在打字的输入框：按请求 id 记住控件与选区，重新挂载后复原。
  assert.match(askFlyoutSource, /const focusDrafts = new Map<string, AskFocusDraft>\(\)/);
  assert.match(askFlyoutSource, /const key = target\.dataset\.askFocus/);
  assert.match(askFlyoutSource, /rememberAskFocus\(flyoutId, \{ key, \.\.\.selection \}\)/);
  assert.match(askFlyoutSource, /querySelector<HTMLElement>\(`\[data-ask-focus="\$\{current\.key\}"\]`\)/);
  assert.match(askFlyoutSource, /setSelectionRange\(draft\.start, draft\.end\)/);
  // 两个自定义答案输入框都要能被认出来。
  assert.match(questionnaireSource, /<textarea\s+data-ask-focus="custom-answer"/);
  assert.match(askDialogSource, /<textarea\s+data-ask-focus="custom-answer"/);
});

test("a focus record only survives while the input still holds focus", () => {
  // 用户主动把焦点移到选项或浮层外后，首屏落地不该再把人抢回输入框：那样接着敲的字
  // 会把当前题的选项答案改成自定义答案。
  assert.match(askFlyoutSource, /if \(!key\) \{\n(?:.*\n)*?\s+focusDrafts\.delete\(flyoutId\);\n\s+return;/);
  assert.match(askFlyoutSource, /const releaseAskFocus = \(event: ReactFocusEvent<HTMLDivElement>\) => \{/);
  assert.match(askFlyoutSource, /if \(!event\.currentTarget\.isConnected\) return;/);
  assert.match(askFlyoutSource, /if \(next instanceof Node && event\.currentTarget\.contains\(next\)\) return;/);
  assert.match(askFlyoutSource, /onBlur=\{releaseAskFocus\}/);
});

/**
 * 草稿只在前端（localStorage），清理时机必须对准“真的答完了”：
 * 提交是异步的，失败时问卷会留在原地，这时候删掉草稿就等于把用户填的东西弄丢。
 */
test("the draft is dropped only after the server took the answer", () => {
  // 提交成功（返回 true）才删；失败或抛错都保留。
  assert.match(questionnaireSource, /const result = onSubmit\(value\);/);
  assert.match(questionnaireSource, /if \(accepted !== false\) dropAskDraft\(questionnaire\.toolCallId\);/);
  // 取消是明确的放弃：立刻删。
  assert.match(questionnaireSource, /const cancel = \(\) => \{\s*dropAskDraft\(questionnaire\.toolCallId\);/);
  // 提交回调要真的给出成功与否。
  assert.match(agentSessionSource, /return false;[\s\S]{0,300}?const markSubmitting/);
  assert.match(agentSessionSource, /return true;\s*\n\s*\} catch \(error\) \{/);
  assert.match(agentSessionSource, /setAskQuestionnaire\(failed\);\s*\n\s*return false;/);

  // 选择弹窗：回答（选选项 / 提交自定义答案 / 取消）之后才清。
  assert.match(askDialogSource, /dropAskDraft\(request\.id\);\s*onSelect\(request, option\);/);
  assert.match(askDialogSource, /dropAskDraft\(request\.id\);\s*onCustomSubmit\(/);
  assert.match(askDialogSource, /dropAskDraft\(request\.id\);\s*onCancel\(request\);/);
});

/** 自定义答案现在是常驻输入框：切走再回来（重新挂载）时必须把正文接回来。 */
test("the custom answer text comes back with the remounted card", () => {
  assert.match(askDialogSource, /setCustomValue\(readAskDraft\(request\.id\)\?\.customText \?\? ""\)/);
  assert.match(askDialogSource, /value=\{customValue\}/);
  assert.match(askDialogSource, /onChange=\{\(event\) => updateCustomValue\(event\.target\.value\)\}/);
});
