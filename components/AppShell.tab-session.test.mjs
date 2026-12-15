import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const shell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const navigation = await readFile(new URL("../hooks/useSessionNavigation.ts", import.meta.url), "utf8");

test("首帧不读取标签页存储，挂载后才恢复", () => {
  assert.match(shell, /useState\(\(\) => getInitialNavigation\(searchParams \?\? new URLSearchParams\(\)\)\)/);
  assert.match(shell, /useLayoutEffect\(\(\) => \{\s+const next = withTabOpen\(initialNavigation, getTabOpen\(\)\)/);
  assert.match(shell, /if \(next\.sessionId\) markInitialRestorePending\(\)/);
  assert.doesNotMatch(shell, /suppressHydrationWarning/);
});

test("恢复会话更新 URL，显式新会话在本标签记住 cwd 与置顶意图", () => {
  assert.match(navigation, /if \(!isRestore \|\| new URLSearchParams\(window\.location\.search\)\.get\("session"\) !== session\.id\) \{\s+replaceSessionUrl\(session\.id\)/);
  assert.match(navigation, /setTabOpenNewSession\(cwd, undefined, \{ topPinOnCreate: Boolean\(options\?\.topPinOnCreate\) \}\);[\s\S]*?url\.searchParams\.set\("cwd", cwd\)/);
});

test("刷新恢复空白草稿时把标签页里的置顶意图交给创建入口", () => {
  assert.match(shell, /beginInitialCwd\(validatedCwd, \{ topPinOnCreate: initialNavigation\.newSessionTopPin === true \}\)/);
  assert.match(shell, /withTabOpen\(initialNavigation, getTabOpen\(\)\)/);
  // 布局阶段先记下目录，避免首帧旧闭包把置顶意图覆盖成普通新建。
  assert.match(shell, /if \(next\.newSessionTopPin && next\.requestedCwd\) markInitialDraftTopPin\(next\.requestedCwd\)/);
});

test("移除工作树后新会话走目录选择，保留置顶意图并丢弃已经切走的结果", () => {
  assert.match(shell, /planNewSessionDirectory\(cwd, removedDirectory\?\.cwd/);
  assert.match(shell, /if \(plan\.needsFolderPicker\)[\s\S]*?setFolderRequest\(\{ key: sessionKey, \.\.\.options \}\)/);
  assert.match(shell, /startNewSession\(id, plan\.cwd \?\? cwd, options\)/);
  assert.match(shell, /await validateSessionDirectory\(path\);\s*if \(!isNavigationActive\(folderRequest\.key\)\) return;[\s\S]*?topPinOnCreate: folderRequest\.topPinOnCreate/);
});

test("创建完成回调捕获各自草稿的置顶意图，旧异步完成后不污染同目录新草稿", () => {
  assert.match(shell, /handleSessionCreated\(session, options, draftTopPinIntent\)/);
  assert.match(shell, /handleSessionCreatedInBackground\(session, draftTopPinIntent\)/);
  assert.match(shell, /onSessionCreated=\{handleSessionCreatedForNavigation\}/);
  assert.match(shell, /onSessionCreatedInBackground=\{handleSessionCreatedInBackgroundForNavigation\}/);
  assert.match(shell, /onPendingNewSessionEvent=\{dispatchPendingNewSession\}/);
  assert.match(shell, /onNewSessionCwdChange=\{updateDraftCwd\}/);
  // 不能退回按 cwd/会话累积的全局表：草稿意图必须跟着挂载时的回调走。
  assert.doesNotMatch(shell, /draftTopPinTokensRef|inFlightTopPinTokensRef/);
});

test("切换与删除会话时标签页记忆不回跳旧会话", () => {
  assert.match(navigation, /setTabOpenSession\(selectedSession\.id\)/);
  assert.match(navigation, /clearTabOpenSession\(sessionId\);[\s\S]*?setSelectedSession\(null\)/);
});
