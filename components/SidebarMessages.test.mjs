import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./SidebarMessages.tsx", import.meta.url), "utf8");
const hookSource = readFileSync(new URL("../hooks/useSidebarMessages.ts", import.meta.url), "utf8");
const libSource = readFileSync(new URL("../lib/sidebar-messages.ts", import.meta.url), "utf8");

test("消息列表是受控组件：状态由 useSidebarMessages 提供", () => {
  assert.match(source, /messages: readonly SidebarMessage\[\]/);
  assert.match(source, /onMarkAllRead: \(\) => void/);
  assert.match(source, /onRemove: \(message: SidebarMessage\) => void/);
  // 已读/移除不再由列表组件自己记，避免角标与列表各算一套。
  assert.doesNotMatch(source, /localStorage/);
  assert.doesNotMatch(source, /useState<.*Set<string>/);
});

test("会话已归档或删除的消息行灰掉、不渲染成按钮", () => {
  assert.match(source, /sessionAvailable: \(sessionId: string\) => boolean/);
  assert.match(source, /available=\{sessionAvailable\(message\.sessionId\)\}/);
  // 打得开才给按钮；打不开给的是不可点的 div，点它不会有任何动作。
  assert.match(source, /\{available \? \(\n\s*<button type="button" className="sidebar-msg-main" onClick=\{\(\) => onOpen\(message\)\}>/);
  assert.match(source, /<div className="sidebar-msg-main" title=\{unavailableHint\} aria-disabled="true">/);
  assert.match(source, /is-unavailable/);
});

test("会话名与项目名用当前数据，记录里的只是兜底快照", () => {
  // 新会话建记录那一刻还叫不出名字、项目也可能是空的：行上要按现在的会话表显示，
  // 否则列表里只剩一个点和时间，看起来像「没有这条消息」。
  assert.match(source, /describeLive\?: \(sessionId: string\) => \{ title: string; project: string \} \| null/);
  assert.match(source, /const title = message\.text \|\| live\?\.title \|\| message\.title \|\| t\("sidebar\.untitledSession"\)/);
  assert.match(source, /const project = live\?\.project \|\| message\.project/);
  assert.match(source, /live=\{describeLive\?\.\(message\.sessionId\) \?\? null\}/);
});

test("已经打开过的会话不必逐条点：页面被看着时它的消息自动算已读", () => {
  assert.match(hookSource, /subscribePageAttention/);
  assert.match(hookSource, /if \(!pageAttended \|\| !selectedSessionId\) return;/);
  assert.match(hookSource, /markSeenSessionsRead\(new Set\(\[selectedSessionId\]\)\)/);
  // 后台标签页上挂着同一个会话不等于看过。
  assert.match(hookSource, /isPageAttended\(\)/);
});

test("别的标签页或另一台设备看过之后，这边的消息也清", () => {
  assert.match(hookSource, /readAt: Readonly<Record<string, number>>/);
  assert.match(hookSource, /markReceiptsRead\(current, readAt\)/);
});

test("事件级 id：ask / 未读 / 完成 / 通知各自按事件生成", () => {
  assert.match(hookSource, /id: `ask:\$\{sessionId\}:\$\{now\}`/);
  assert.match(hookSource, /id: `unread:\$\{sessionId\}:\$\{stamp\}`/);
  assert.match(hookSource, /id: `done:\$\{completedTransitions\.revision\}:\$\{sessionId\}`/);
  assert.match(hookSource, /id: `notify:\$\{event\.sessionId\}:\$\{event\.requestId\}`/);
});

test("团队只有 Leader 的未读/完成进消息，普通成员跑完不计", () => {
  assert.match(hookSource, /if \(isTeamMember && !leaderIdsRef\.current\.has\(sessionId\)\) continue;/);
  assert.match(hookSource, /teamMemberIdsRef\.current\.has\(sessionId\) && !leaderIdsRef\.current\.has\(sessionId\)/);
});

test("Leader 主动通知接 attention 总线的 notify 事件", () => {
  assert.match(hookSource, /subscribeAttentionEvents/);
  assert.match(hookSource, /if \(event\.kind !== "notify"\) return;/);
});

test("未读全留、已读只保留最近 30 条；首帧不覆盖已存记录", () => {
  assert.match(libSource, /READ_HISTORY_LIMIT = 30/);
  assert.match(libSource, /slice\(0, READ_HISTORY_LIMIT\)/);
  assert.match(hookSource, /skipFirstSaveRef/);
  assert.match(hookSource, /setMessages\(loadSidebarMessages\(\)\)/);
});

// 消息时间必须和已读回执（服务端时钟）同域，否则「另一台设备已经看过」会因本机时钟偏差误判。
test("消息时间用服务端时钟，完成消息按服务端记录的完成时间比较", () => {
  assert.match(hookSource, /const now = getServerNow\(\);/);
  assert.match(hookSource, /createdAt: getUnreadMarkTime\(sessionId\) \|\| now,/);
  assert.doesNotMatch(hookSource, /createdAt: Date\.now\(\)/);
});

test("团队名单没就绪前不建消息行，到齐后回收误建的普通成员记录", () => {
  assert.match(hookSource, /teamsReady: boolean;/);
  // 未读与完成两个 effect 都要先看名单是否就绪，否则空名单会把普通成员当成普通会话。
  assert.match(hookSource, /if \(!teamsReady\) return;\n {4}const now = getServerNow\(\);/);
  assert.match(hookSource, /if \(!teamsReady\) return;\n {4}if \(completedTransitions\.revision === handledTransitionRef\.current\) return;/);
  assert.match(hookSource, /dropPlainTeamMemberMessages\(/);
  assert.match(hookSource, /teamMemberSessionIds\.has\(sessionId\) && !leaderSessionIds\.has\(sessionId\)/);
});

test("「全部已读」同时清服务端未读标记，不再只是本地置灰", () => {
  assert.match(hookSource, /const sendReadReceipt = useCallback\(\(sessionId: string\) => \{/);
  assert.match(hookSource, /fetch\(`\/api\/sessions\/\$\{encodeURIComponent\(sessionId\)\}\/read`, \{ method: "POST" \}\)/);
  assert.match(hookSource, /for \(const sessionId of sessionIdsToMarkRead\(messagesRef\.current, ids\)\) sendReadReceipt\(sessionId\);/);
  assert.match(hookSource, /for \(const sessionId of sessionIdsToMarkRead\(messagesRef\.current\)\) sendReadReceipt\(sessionId\);/);
  // 回执失败不能让按钮看起来没反应：本地状态照旧置读，下次点还会再发。
  assert.match(hookSource, /失败不回滚本地状态/);
});
